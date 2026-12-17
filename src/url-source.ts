import { lookup } from "node:dns/promises";
import { get as httpGet } from "node:http";
import { get as httpsGet } from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { Parser } from "htmlparser2";

export function htmlText(html: string) {
  const chunks: string[] = [];
  const skip = new Set([
    "head",
    "script",
    "style",
    "template",
    "noscript",
    "svg",
  ]);
  let hidden = 0;
  const parser = new Parser(
    {
      onopentag(tag) {
        if (skip.has(tag)) hidden++;
        if (
          !hidden &&
          ["br", "p", "li", "tr", "section", "h1", "h2", "h3", "h4"].includes(
            tag,
          )
        )
          chunks.push("\n");
      },
      onclosetag(tag) {
        if (skip.has(tag) && hidden) hidden--;
        if (
          !hidden &&
          ["p", "li", "tr", "div", "section", "h1", "h2", "h3", "h4"].includes(
            tag,
          )
        )
          chunks.push("\n");
      },
      ontext(value) {
        if (!hidden) chunks.push(value);
      },
    },
    { decodeEntities: true },
  );
  parser.end(html);
  return chunks
    .join("")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]*\n+/g, "\n")
    .trim();
}
export async function fetchDocument(address: string) {
  const signal = AbortSignal.timeout(15000);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const url = new URL(address);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port
    )
      throw Error("URL_NOT_ALLOWED");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const dns = isIP(host)
      ? [{ address: host }]
      : await Promise.race([
          lookup(host, { all: true }),
          new Promise<never>((_, reject) =>
            signal.addEventListener(
              "abort",
              () => reject(Error("URL_TIMEOUT")),
              { once: true },
            ),
          ),
        ]);
    if (
      !dns.length ||
      dns.some((r) => ipaddr.process(r.address).range() !== "unicast")
    )
      throw Error("URL_NOT_PUBLIC");
    const get = url.protocol === "https:" ? httpsGet : httpGet;
    const res = await new Promise<import("node:http").IncomingMessage>(
      (resolve, reject) => {
        // Connect to the inspected address. Preserve the original host for TLS and HTTP.
        get(
          {
            hostname: dns[0].address,
            servername: isIP(host) ? undefined : host,
            headers: {
              host: url.host,
              accept: "text/plain,text/html,application/pdf,*/*;q=0.3",
            },
            path: url.pathname + url.search,
            signal,
            agent: false,
          },
          resolve,
        ).on("error", reject);
      },
    );
    if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0)) {
      res.destroy();
      if (!res.headers.location) throw Error("INVALID_REDIRECT");
      address = new URL(res.headers.location, url).href;
      continue;
    }
    if (res.statusCode !== 200) {
      res.destroy();
      throw Error("URL_HTTP_" + res.statusCode);
    }
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) {
        res.destroy();
        throw Error("SOURCE_SIZE_LIMIT");
      }
      parts.push(Buffer.from(chunk));
    }
    return {
      bytes: Buffer.concat(parts),
      finalUrl: url.href,
      mime: res.headers["content-type"]?.split(";")[0].trim().toLowerCase(),
      etag: res.headers.etag,
      modified: res.headers["last-modified"],
    };
  }
  throw Error("TOO_MANY_REDIRECTS");
}
