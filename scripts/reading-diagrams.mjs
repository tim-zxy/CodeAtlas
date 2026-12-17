import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { DomUtils, parseDocument } from 'htmlparser2';

const runBrowser=promisify(execFile);

function page(sources,nonce) {
  const data=JSON.stringify(sources).replaceAll('<','\\u003c');
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob:; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>html,body{margin:0;background:#fff}svg{display:block;height:auto;max-width:1200px}</style>
<div id="chart"></div><script nonce="${nonce}" src="mermaid.js"></script><script nonce="${nonce}">
mermaid.initialize({startOnLoad:false,securityLevel:'strict',htmlLabels:false,maxTextSize:25000,maxEdges:120,
  theme:'neutral',themeVariables:{fontFamily:'Microsoft YaHei, Noto Sans CJK SC, sans-serif',fontSize:'17px'}});
const chart=document.getElementById('chart');
async function draw(source,index) {
  try { await mermaid.parse(source); }
  catch { throw Error('MERMAID_SYNTAX_FAILED'); }
  let svg;
  try { ({svg}=await mermaid.render('reading-graph-'+index,source)); }
  catch { throw Error('MERMAID_LAYOUT_FAILED'); }
  const parsed=new DOMParser().parseFromString(svg,'image/svg+xml');
  const image=parsed.documentElement;
  if(image.localName!=='svg'||image.querySelector('script, foreignObject, image, a, iframe, object, embed')) throw Error('UNSAFE_SVG');
  for(const element of [image,...image.querySelectorAll('*')]) for(const attr of element.attributes)
    if(/^on/i.test(attr.name)||(/(?:^|:)href$/i.test(attr.name)&&!attr.value.startsWith('#'))) throw Error('UNSAFE_SVG');
  const measured=document.importNode(image,true);
  chart.replaceChildren(measured);
  await document.fonts.ready;
  const view=measured.viewBox.baseVal;
  if(view.width<10||view.height<10) throw Error('UNSUPPORTED_DIMENSIONS');
  const scale=Math.min(1,1200/view.width,1900/view.height);
  const width=Math.ceil(view.width*scale),height=Math.ceil(view.height*scale);
  image.removeAttribute('style');
  image.setAttribute('width',width);
  image.setAttribute('height',height);
  const serialized=new XMLSerializer().serializeToString(image);
  const url=URL.createObjectURL(new Blob([serialized],{type:'image/svg+xml'}));
  try {
    const bitmap=new Image();bitmap.src=url;await bitmap.decode();
    const canvas=document.createElement('canvas');canvas.width=width+32;canvas.height=height+32;
    const context=canvas.getContext('2d');context.fillStyle='#fff';context.fillRect(0,0,canvas.width,canvas.height);
    context.drawImage(bitmap,16,16,width,height);
    return canvas.toDataURL('image/png').split(',')[1];
  } finally { URL.revokeObjectURL(url);chart.replaceChildren(); }
}
(async()=>{
  const results=[];
  for (const [index,source] of ${data}.entries()) {
    try { results.push({status:'STATIC_PNG',png:await draw(source,index)}); }
    catch(error) { results.push({status:['UNSAFE_SVG','MERMAID_SYNTAX_FAILED','MERMAID_LAYOUT_FAILED','UNSUPPORTED_DIMENSIONS'].includes(error.message) ? error.message : 'MERMAID_RASTER_FAILED'}); }
  }
  const output=document.createElement('pre');output.id='diagram-output';output.textContent=JSON.stringify(results);document.body.append(output);
})();
</script>`;
}

export async function renderReadingDiagrams(diagrams,{browser,mermaid,stage}) {
  if (!lstatSync(resolve(browser)).isFile() || !lstatSync(resolve(mermaid)).isFile())
    throw Error('Static diagrams require an ordinary browser executable and Mermaid bundle');
  const eligible = diagrams.filter(graph=>{
    if (graph.source.length<=25000 && !/%%\s*\{|^\s*---\s*$|(?:^|\s)(?:click|link|links)\s|<\/?[a-z!/]|(?:https?|file|javascript|data):/im.test(graph.source)) return true;
    graph.status='UNSAFE_MERMAID';
    return false;
  });
  if (!eligible.length) return;
  const temp=mkdtempSync(join(stage,'.diagram-build-'));
  try {
    copyFileSync(resolve(mermaid),join(temp,'mermaid.js'));
    const tempPage=join(temp,'chart.html');
    writeFileSync(tempPage,page(eligible.map(graph=>graph.source),randomBytes(16).toString('hex')));
    const {stdout}=await runBrowser(resolve(browser),['--headless=new','--disable-gpu','--no-first-run','--disable-background-networking',
      '--disable-component-update','--disable-sync','--disable-extensions','--proxy-server=127.0.0.1:9',
      '--proxy-bypass-list=<-loopback>',`--user-data-dir=${join(temp,'profile')}`,'--window-size=1366,768',
      '--virtual-time-budget=12000','--dump-dom',pathToFileURL(tempPage).href],
      {windowsHide:true,maxBuffer:64*1024*1024,timeout:45000});
    const output=DomUtils.findOne(element=>element.attribs.id==='diagram-output',parseDocument(stdout).children);
    if (!output) throw Error('Local Chromium returned no completed diagram render');
    const results=JSON.parse(DomUtils.textContent(output));
    if (!Array.isArray(results) || results.length!==eligible.length) throw Error('Local Chromium returned an incomplete render');
    for (const [index,result] of results.entries()) {
      if (result.png && Buffer.from(result.png,'base64').subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))
        eligible[index].png=result.png;
      eligible[index].status=!eligible[index].png && result.status==='STATIC_PNG' ? 'BROWSER_NO_STATIC_IMAGE' : result.status;
    }
  } catch (error) {
    for (const graph of eligible) if (!graph.status) graph.status='BROWSER_UNAVAILABLE';
    console.error(error.message.split('\n')[0]);
  } finally {
    rmSync(temp,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
