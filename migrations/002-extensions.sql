-- P1 reference DDL. Application checks external refs against immutable snapshots;
-- P0 cannot use external refs before this migration. No document binary stored in DB.
CREATE TABLE external_sources (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('file','url')), original_uri TEXT NOT NULL,
 category TEXT NOT NULL, authority TEXT NOT NULL CHECK(authority IN ('AUTHORITATIVE','SUPPORTING','REFERENCE','UNKNOWN')),
 import_mode TEXT NOT NULL CHECK(import_mode IN ('managed','linked','url')), metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)), created_at INTEGER NOT NULL
);
CREATE TABLE external_source_snapshots (
 id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES external_sources(id), version_label TEXT, original_name TEXT NOT NULL,
 content_hash TEXT NOT NULL, raw_object_key TEXT, extracted_object_key TEXT, extractor_version TEXT NOT NULL,
 extraction_status TEXT NOT NULL CHECK(extraction_status IN ('SUCCESS','PARTIAL','FAILED','NEEDS_OCR')),
 quality_json TEXT NOT NULL CHECK(json_valid(quality_json)), http_metadata_json TEXT,
 created_at INTEGER NOT NULL, UNIQUE(source_id,content_hash,extractor_version), UNIQUE(id,source_id)
);
CREATE TABLE external_source_bindings (
 id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES external_sources(id), scope_id TEXT NOT NULL REFERENCES scopes(id),
 current_snapshot_id TEXT, applicability_json TEXT NOT NULL CHECK(json_valid(applicability_json)),
 validity TEXT NOT NULL CHECK(validity IN ('VALID','REVIEW_DUE','EXPIRED','DISPUTED','UNKNOWN')),
 enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), updated_at INTEGER NOT NULL,
 FOREIGN KEY(current_snapshot_id,source_id) REFERENCES external_source_snapshots(id,source_id)
);
CREATE TABLE external_source_relations (
 from_snapshot_id TEXT NOT NULL REFERENCES external_source_snapshots(id), to_snapshot_id TEXT NOT NULL REFERENCES external_source_snapshots(id),
 relation_type TEXT NOT NULL CHECK(relation_type IN ('SUPERSEDES','RELATED_TO','CONTRADICTS','DUPLICATE_OF','DERIVED_FROM')),
 applicability_json TEXT NOT NULL CHECK(json_valid(applicability_json)), created_at INTEGER NOT NULL,
 PRIMARY KEY(from_snapshot_id,to_snapshot_id,relation_type), CHECK(from_snapshot_id<>to_snapshot_id)
);
CREATE TABLE external_source_segments (
 id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES external_source_snapshots(id), segment_key TEXT NOT NULL,
 heading_path_json TEXT NOT NULL CHECK(json_valid(heading_path_json)), locator_json TEXT NOT NULL CHECK(json_valid(locator_json)),
 content_hash TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(snapshot_id,segment_key)
);
CREATE TABLE template_packages (
 id TEXT NOT NULL, version TEXT NOT NULL, package_hash TEXT NOT NULL, manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
 object_key TEXT NOT NULL, install_scope TEXT NOT NULL, installed_at INTEGER NOT NULL, PRIMARY KEY(id,version,install_scope)
);
CREATE INDEX idx_source_bindings_scope ON external_source_bindings(scope_id,enabled);
CREATE INDEX idx_source_rel_target ON external_source_relations(to_snapshot_id);
CREATE VIRTUAL TABLE external_fts USING fts5(segment_id UNINDEXED,snapshot_id UNINDEXED,heading,content);
PRAGMA user_version=2;
