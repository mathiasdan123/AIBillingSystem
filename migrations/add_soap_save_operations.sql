-- SOAP save operations: one row per Save click on the SOAP notes page, keyed
-- by an operation key the browser mints, so a repeated request returns the
-- records the first one stored instead of storing them again.
--
-- Additive only (new table, new index); nothing existing is altered, so old
-- and new application tasks can run side by side during a rolling deploy.
-- Rows hold no clinical text: the two fingerprints are keyed hashes.
-- session_id / soap_note_id / claim_id are plain ids with no reference, so the
-- row outlives a deleted note or draft claim. Rows go only with their patient
-- or practice (ON DELETE CASCADE); there is no time-based expiry.
CREATE TABLE IF NOT EXISTS soap_save_operations (
    id SERIAL PRIMARY KEY,
    practice_id INTEGER NOT NULL,
    patient_id INTEGER NOT NULL,
    operation_key UUID NOT NULL,
    created_by VARCHAR NOT NULL,
    note_fingerprint VARCHAR(64) NOT NULL,
    session_id INTEGER,
    soap_note_id INTEGER,
    claim_id INTEGER,
    had_claim BOOLEAN DEFAULT FALSE,
    goal_link_state VARCHAR DEFAULT 'none',
    goal_link_count INTEGER DEFAULT 0,
    goal_link_fingerprint VARCHAR(64),
    created_at TIMESTAMP DEFAULT NOW(),
    -- Named as drizzle-kit names them, so `db:push` finds nothing to change.
    CONSTRAINT soap_save_operations_practice_id_practices_id_fk
        FOREIGN KEY (practice_id) REFERENCES practices(id) ON DELETE CASCADE,
    CONSTRAINT soap_save_operations_patient_id_patients_id_fk
        FOREIGN KEY (patient_id) REFERENCES patients(id) ON DELETE CASCADE
);

-- An operation key means something only inside the practice that used it.
CREATE UNIQUE INDEX IF NOT EXISTS uq_soap_save_operations_practice_key
    ON soap_save_operations(practice_id, operation_key);
