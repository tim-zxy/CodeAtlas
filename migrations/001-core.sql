-- CodeAtlas V2 design reference. Apply via transactional migration runner.
CREATE TABLE scopes (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('repository','system','domain','portfolio')),
 parent_id TEXT REFERENCES scopes(id), created_at INTEGER NOT NULL
);
CREATE TABLE repositories (
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL UNIQUE REFERENCES scopes(id), root_key TEXT NOT NULL UNIQUE,
 local_path TEXT NOT NULL, remote TEXT, name TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE scope_repositories (
 scope_id TEXT NOT NULL REFERENCES scopes(id), repository_id TEXT NOT NULL REFERENCES repositories(id),
 role TEXT, position INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope_id,repository_id)
);
CREATE TABLE scope_snapshots (
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(id), manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
 manifest_hash TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(scope_id,manifest_hash)
);
CREATE TABLE knowledge_items (
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(id), kind TEXT NOT NULL CHECK(kind IN ('wiki_page','knowledge_card','system_page','custom_document')),
 logical_key TEXT NOT NULL, parent_id TEXT REFERENCES knowledge_items(id), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
 created_at INTEGER NOT NULL, UNIQUE(scope_id,kind,logical_key)
);
CREATE TABLE client_instances (
 id TEXT PRIMARY KEY, agent TEXT NOT NULL, label TEXT, pid INTEGER, session_nonce TEXT NOT NULL,
 capacity_json TEXT NOT NULL CHECK(json_valid(capacity_json)), task_limit INTEGER NOT NULL CHECK(task_limit BETWEEN 1 AND 8),
 heartbeat_at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('online','offline','unknown'))
);
CREATE TABLE generation_runs (
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(id), snapshot_id TEXT NOT NULL REFERENCES scope_snapshots(id),
 operation TEXT NOT NULL CHECK(operation IN ('generate','update','verify','source_analyze','source_integrate')),
 mode TEXT NOT NULL CHECK(mode IN ('adaptive','template','hybrid')), execution_mode TEXT NOT NULL CHECK(execution_mode IN ('host','standalone')),
 state TEXT NOT NULL CHECK(state IN ('QUEUED','PLANNING','PLANNED','RUNNING','VERIFYING','PUBLISHING','PAUSING','PAUSED','BLOCKED','CANCELLING','CANCELLED','COMPLETED','PARTIAL','FAILED')),
 request_key TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
 client_id TEXT REFERENCES client_instances(id), plan_version INTEGER NOT NULL DEFAULT 0, plan_locked INTEGER NOT NULL DEFAULT 0 CHECK(plan_locked IN (0,1)),
 next_event_seq INTEGER NOT NULL DEFAULT 1, usage_json TEXT, error_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE plan_items (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES generation_runs(id), parent_id TEXT REFERENCES plan_items(id),
 item_id TEXT REFERENCES knowledge_items(id), logical_key TEXT NOT NULL, title TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('domain','page','section','evidence','gate','card')),
 position INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0,
 plan_json TEXT NOT NULL CHECK(json_valid(plan_json)), UNIQUE(run_id,logical_key)
);
CREATE TABLE run_tasks (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES generation_runs(id), plan_item_id TEXT REFERENCES plan_items(id),
 item_id TEXT REFERENCES knowledge_items(id), task_key TEXT NOT NULL, task_type TEXT NOT NULL, language TEXT CHECK(language IN ('zh-CN','en-US')),
 state TEXT NOT NULL CHECK(state IN ('PENDING','QUEUED','RUNNING','SUCCEEDED','RETRY_WAIT','BLOCKED','FAILED','CANCELLED','SKIPPED')),
 priority INTEGER NOT NULL DEFAULT 0, attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0), claim_epoch INTEGER NOT NULL DEFAULT 0 CHECK(claim_epoch>=0),
 input_json TEXT NOT NULL CHECK(json_valid(input_json)), output_json TEXT, checkpoint_ref TEXT,
 result_hash TEXT, error_json TEXT, executor_json TEXT, not_before INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(run_id,task_key)
);
CREATE TABLE scheduler_leases (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES run_tasks(id), client_id TEXT NOT NULL REFERENCES client_instances(id),
 resource_type TEXT NOT NULL CHECK(resource_type IN ('agent_task','model_request')), pool_key TEXT NOT NULL,
 claim_epoch INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('ACTIVE','ORPHANED','RELEASED','EXPIRED')),
 acquired_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX lease_one_task ON scheduler_leases(task_id) WHERE resource_type='agent_task' AND state IN ('ACTIVE','ORPHANED');
CREATE TABLE run_events (
 run_id TEXT NOT NULL REFERENCES generation_runs(id), sequence INTEGER NOT NULL CHECK(sequence>0), event_type TEXT NOT NULL,
 node_id TEXT REFERENCES plan_items(id), task_id TEXT REFERENCES run_tasks(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at INTEGER NOT NULL,
 PRIMARY KEY(run_id,sequence)
);
CREATE TABLE knowledge_revisions (
 id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES knowledge_items(id), language TEXT NOT NULL CHECK(language IN ('zh-CN','en-US')),
 revision_no INTEGER NOT NULL CHECK(revision_no>0), title TEXT NOT NULL, slug TEXT NOT NULL,
 content_format TEXT NOT NULL CHECK(content_format IN ('markdown','json')), content TEXT NOT NULL, content_hash TEXT NOT NULL,
 snapshot_id TEXT NOT NULL REFERENCES scope_snapshots(id), run_id TEXT REFERENCES generation_runs(id),
 origin TEXT NOT NULL CHECK(origin IN ('generated','human_curated','verified_correction')),
 verification TEXT NOT NULL CHECK(verification IN ('UNVERIFIED','VERIFIED','NEEDS_REVIEW')),
 key_facts_json TEXT NOT NULL CHECK(json_valid(key_facts_json)), metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)), created_at INTEGER NOT NULL,
 UNIQUE(item_id,language,revision_no), UNIQUE(id,item_id,language)
);
CREATE TABLE knowledge_publications (
 item_id TEXT NOT NULL REFERENCES knowledge_items(id), language TEXT NOT NULL CHECK(language IN ('zh-CN','en-US')),
 revision_id TEXT NOT NULL, freshness TEXT NOT NULL CHECK(freshness IN ('CURRENT','AFFECTED','STALE','UNKNOWN')),
 conflict TEXT NOT NULL DEFAULT 'NONE' CHECK(conflict IN ('NONE','DISPUTED')),
 reason_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(reason_json)), published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 PRIMARY KEY(item_id,language), FOREIGN KEY(revision_id,item_id,language) REFERENCES knowledge_revisions(id,item_id,language)
);
CREATE TABLE source_references (
 id TEXT PRIMARY KEY, revision_id TEXT REFERENCES knowledge_revisions(id), task_id TEXT REFERENCES run_tasks(id),
 kind TEXT NOT NULL CHECK(kind IN ('repository','external')), repository_id TEXT REFERENCES repositories(id), commit_sha TEXT, path TEXT,
 external_snapshot_id TEXT, locator_json TEXT NOT NULL CHECK(json_valid(locator_json)), content_hash TEXT,
 role TEXT NOT NULL CHECK(role IN ('READ','CITED','VERIFIED')), proof_kind TEXT CHECK(proof_kind IN ('LOCATOR','SEMANTIC')),
 observation TEXT NOT NULL CHECK(observation IN ('observed','reported','verified')),
 CHECK((revision_id IS NOT NULL) <> (task_id IS NOT NULL)),
 CHECK((kind='repository' AND repository_id IS NOT NULL AND commit_sha IS NOT NULL AND path IS NOT NULL AND external_snapshot_id IS NULL)
    OR (kind='external' AND external_snapshot_id IS NOT NULL AND repository_id IS NULL AND commit_sha IS NULL AND path IS NULL)),
 CHECK((role='VERIFIED' AND proof_kind IS NOT NULL) OR (role<>'VERIFIED' AND proof_kind IS NULL))
);
CREATE TABLE knowledge_relations (
 from_item_id TEXT NOT NULL REFERENCES knowledge_items(id), to_item_id TEXT NOT NULL REFERENCES knowledge_items(id), relation_type TEXT NOT NULL,
 PRIMARY KEY(from_item_id,to_item_id,relation_type)
);
CREATE TABLE workspace_relations (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES scopes(id), snapshot_id TEXT NOT NULL REFERENCES scope_snapshots(id),
 identity_key TEXT NOT NULL, source_repository_id TEXT NOT NULL REFERENCES repositories(id), target_repository_id TEXT REFERENCES repositories(id),
 relation_type TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('CONFIRMED','INFERRED','UNKNOWN','CONFLICT')),
 contract_json TEXT NOT NULL CHECK(json_valid(contract_json)), evidence_json TEXT NOT NULL CHECK(json_valid(evidence_json)),
 summary TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(workspace_id,snapshot_id,identity_key),
 CHECK(status<>'CONFIRMED' OR target_repository_id IS NOT NULL)
);
CREATE TABLE knowledge_overlays (
 id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES knowledge_items(id), language TEXT NOT NULL CHECK(language IN ('zh-CN','en-US')),
 base_revision_id TEXT REFERENCES knowledge_revisions(id), kind TEXT NOT NULL CHECK(kind IN ('append_section','replace_section','protect_page')),
 section_key TEXT, content TEXT, active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)), created_at INTEGER NOT NULL
);
CREATE TABLE runtime_settings (key TEXT PRIMARY KEY,value_json TEXT NOT NULL CHECK(json_valid(value_json)), updated_at INTEGER NOT NULL);
CREATE TABLE feedback_events (
 id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES scopes(id), item_id TEXT REFERENCES knowledge_items(id), revision_id TEXT REFERENCES knowledge_revisions(id),
 kind TEXT NOT NULL CHECK(kind IN ('helpful','missing','incorrect','outdated','contradicted')), summary TEXT, evidence_json TEXT,
 state TEXT NOT NULL CHECK(state IN ('pending','resolved','dismissed')), created_at INTEGER NOT NULL
);
CREATE INDEX idx_items_scope ON knowledge_items(scope_id,kind,status);
CREATE INDEX idx_refs_path ON source_references(repository_id,path);
CREATE INDEX idx_refs_revision ON source_references(revision_id);
CREATE INDEX idx_refs_task ON source_references(task_id);
CREATE INDEX idx_refs_external ON source_references(external_snapshot_id);
CREATE INDEX idx_runs ON generation_runs(scope_id,state);
CREATE INDEX idx_tasks_queue ON run_tasks(run_id,state,priority,not_before);
CREATE INDEX idx_leases_pool ON scheduler_leases(resource_type,pool_key,state);
CREATE INDEX idx_leases_client ON scheduler_leases(client_id,state);
CREATE INDEX idx_rel_source ON workspace_relations(source_repository_id,snapshot_id);
CREATE INDEX idx_rel_target ON workspace_relations(target_repository_id,snapshot_id);
CREATE VIRTUAL TABLE knowledge_fts USING fts5(item_id UNINDEXED, revision_id UNINDEXED, language UNINDEXED,title,content);
PRAGMA user_version=1;
