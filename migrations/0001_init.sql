CREATE TABLE IF NOT EXISTS agreements (
	cla_sha256 TEXT PRIMARY KEY CHECK (
		length(cla_sha256) = 64 AND cla_sha256 NOT GLOB '*[^0-9a-f]*'
	),
	content TEXT NOT NULL,
	first_seen_at TEXT NOT NULL CHECK (
		first_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', first_seen_at)
	)
) STRICT;

CREATE TRIGGER IF NOT EXISTS agreements_no_replace
BEFORE INSERT ON agreements
WHEN EXISTS (SELECT 1 FROM agreements WHERE cla_sha256 = NEW.cla_sha256)
BEGIN
	SELECT RAISE(ABORT, 'agreements is append-only');
END;

CREATE TRIGGER IF NOT EXISTS agreements_no_update
BEFORE UPDATE ON agreements
BEGIN
	SELECT RAISE(ABORT, 'agreements is append-only');
END;

CREATE TABLE IF NOT EXISTS cla_events (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	action TEXT NOT NULL CHECK (action IN ('granted', 'revoked')),
	-- repo:<GitHub repository ID>, which survives renames.
	scope TEXT NOT NULL CHECK (
		scope GLOB 'repo:[1-9]*' AND substr(scope, 6) NOT GLOB '*[^0-9]*'
	),
	cla_sha256 TEXT NOT NULL REFERENCES agreements(cla_sha256),
	github_user_id INTEGER NOT NULL,
	pull_request INTEGER,
	comment_id INTEGER,
	comment_body TEXT,
	-- Canonical UTC ISO-8601 strings keep timestamp comparisons unambiguous.
	occurred_at TEXT NOT NULL CHECK (
		occurred_at = strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at)
	),
	recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) CHECK (
		recorded_at = strftime('%Y-%m-%dT%H:%M:%fZ', recorded_at)
	),
	CHECK (
		action = 'revoked' OR (
			pull_request IS NOT NULL AND comment_id IS NOT NULL AND comment_body IS NOT NULL
		)
	)
) STRICT;

CREATE TRIGGER IF NOT EXISTS cla_events_no_replace
BEFORE INSERT ON cla_events
WHEN (NEW.seq IS NOT NULL AND EXISTS (SELECT 1 FROM cla_events WHERE seq = NEW.seq))
	OR (
		NEW.comment_id IS NOT NULL AND EXISTS (
			SELECT 1 FROM cla_events WHERE scope = NEW.scope AND comment_id = NEW.comment_id
		)
	)
BEGIN
	SELECT RAISE(ABORT, 'cla_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS cla_events_no_update
BEFORE UPDATE ON cla_events
BEGIN
	SELECT RAISE(ABORT, 'cla_events is append-only');
END;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cla_events_comment
	ON cla_events (scope, comment_id)
	WHERE comment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cla_events_lookup
	ON cla_events (cla_sha256, github_user_id, scope);
