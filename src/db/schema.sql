CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    business_name TEXT NOT NULL,
    normalized_name TEXT NOT NULL,
    niche TEXT NOT NULL,
    address TEXT,
    city TEXT NOT NULL,
    county TEXT,
    state TEXT NOT NULL,
    zip TEXT,
    phone TEXT,
    website_url TEXT,
    root_domain TEXT,
    google_rating REAL,
    google_review_count INTEGER DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'DISCOVERED' CHECK(status IN ('DISCOVERED', 'AUDITED', 'ENRICHED', 'VERIFIED', 'PITCHED', 'SENT', 'SKIPPED', 'FAILED', 'CALL')),
    failure_reason TEXT,
    audit_ttfb_ms INTEGER,
    audit_load_ms INTEGER,
    audit_ssl_valid INTEGER DEFAULT 0,
    audit_has_viewport INTEGER DEFAULT 0,
    audit_copyright_year INTEGER,
    audit_cms_detected TEXT,
    audit_chat_widget TEXT,
    audit_booking_tool TEXT,
    audit_broken_links_count INTEGER DEFAULT 0,
    audit_missing_h1 INTEGER DEFAULT 0,
    audit_form_issues TEXT,
    audit_primary_flaw TEXT,
    audit_raw_json TEXT,
    sos_entity_number TEXT,
    sos_status TEXT,
    sos_registered_agent TEXT,
    sos_officer_name TEXT,
    owner_first_name TEXT,
    owner_last_name TEXT,
    owner_role TEXT,
    owner_source TEXT,
    scraped_emails_json TEXT,
    candidate_emails_json TEXT,
    verified_email TEXT,
    email_verification_method TEXT,
    pitch_subject TEXT,
    pitch_body TEXT,
    approved_at TEXT,
    sent_at TEXT,
    smtp_message_id TEXT,
    outcome TEXT,
    outcome_note TEXT,
    outcome_at TEXT,
    followups_sent INTEGER DEFAULT 0,
    last_followup_at TEXT,
    last_read_at TEXT,
    call_attempts INTEGER DEFAULT 0,
    last_called_at TEXT,
    callback_at TEXT,
    session TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Opt-outs: an email address or a whole domain that must never be contacted again. Kept apart from leads so a
-- status change or a device merge can never lose one; devices union their lists.
CREATE TABLE IF NOT EXISTS suppressions (
    value TEXT PRIMARY KEY,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Every email to and from a business, and call notes, for the one-conversation-per-business view. Keyed by the
-- email's Message-ID (call notes get their own id) so devices can union them without duplicates.
CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    dedupe_key TEXT NOT NULL,
    direction TEXT NOT NULL CHECK(direction IN ('in', 'out', 'note')),
    at TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_lead ON messages(dedupe_key, at);

CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
CREATE INDEX IF NOT EXISTS idx_leads_domain ON leads(root_domain);
CREATE INDEX IF NOT EXISTS idx_leads_state_city ON leads(state, city);
