CREATE TABLE IF NOT EXISTS agreements (
	cla_sha256 TEXT PRIMARY KEY CHECK (cla_sha256 = lower(cla_sha256)),
	content TEXT NOT NULL,
	first_seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cla_events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	action TEXT NOT NULL CHECK (action IN ('granted', 'revoked')),
	-- repo:<GitHub repository ID>, which survives renames, or ccla:<entity_slug>.
	scope TEXT NOT NULL CHECK (
		(scope GLOB 'repo:[1-9]*' AND substr(scope, 6) NOT GLOB '*[^0-9]*')
		OR (scope GLOB 'ccla:?*' AND scope = lower(scope))
	),
	cla_sha256 TEXT NOT NULL CHECK (cla_sha256 = lower(cla_sha256)),
	github_user_id INTEGER NOT NULL,
	pull_request INTEGER,
	comment_id INTEGER,
	accepted_text TEXT,
	-- The replay guard compares timestamps, and a NULL comparison would let a grant through.
	occurred_at TEXT NOT NULL CHECK (unixepoch(occurred_at, 'subsec') IS NOT NULL)
);

CREATE TRIGGER IF NOT EXISTS cla_events_no_update
BEFORE UPDATE ON cla_events
BEGIN
	SELECT RAISE(ABORT, 'cla_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS cla_events_no_delete
BEFORE DELETE ON cla_events
BEGIN
	SELECT RAISE(ABORT, 'cla_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS agreements_no_update
BEFORE UPDATE ON agreements
BEGIN
	SELECT RAISE(ABORT, 'agreements is append-only');
END;

CREATE TRIGGER IF NOT EXISTS agreements_no_delete
BEFORE DELETE ON agreements
BEGIN
	SELECT RAISE(ABORT, 'agreements is append-only');
END;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cla_events_comment
	ON cla_events (scope, comment_id)
	WHERE comment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cla_events_lookup
	ON cla_events (cla_sha256, github_user_id, scope);

CREATE TABLE IF NOT EXISTS ccla_records (
	entity_slug TEXT PRIMARY KEY CHECK (entity_slug = lower(entity_slug)),
	entity_name TEXT NOT NULL,
	cla_sha256 TEXT NOT NULL CHECK (cla_sha256 = lower(cla_sha256)),
	document_sha256 TEXT NOT NULL CHECK (document_sha256 = lower(document_sha256)),
	repositories_json TEXT NOT NULL CHECK (json_valid(repositories_json) AND json_type(repositories_json) = 'array'),
	corporate_domains_json TEXT NOT NULL CHECK (json_valid(corporate_domains_json) AND json_type(corporate_domains_json) = 'array')
);
