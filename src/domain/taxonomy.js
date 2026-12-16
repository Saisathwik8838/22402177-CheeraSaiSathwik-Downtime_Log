/**
 * Taxonomy is data, never code. Versions are immutable; a new version is new
 * rows and a publish-time code map (DESIGN.md D4).
 */

export function latestPublishedVersion(db) {
  return db
    .prepare(
      `SELECT version FROM taxonomy_versions
        WHERE status = 'published'
        ORDER BY version DESC LIMIT 1`,
    )
    .get()?.version ?? null;
}

export function getTaxonomy(db, version) {
  const header = db.prepare('SELECT * FROM taxonomy_versions WHERE version = ?').get(version);
  if (!header) return null;

  const rows = db
    .prepare('SELECT * FROM reason_codes WHERE version = ? ORDER BY sort_order, code')
    .all(version);

  return { ...header, codes: rows.map(toPublicCode) };
}

/** Shape the client consumes: no internal flag plumbing, effective rules resolved. */
export function toPublicCode(row) {
  return {
    code: row.code,
    parent_code: row.parent_code,
    label: row.label,
    group_label: row.group_label,
    requires_comment: Boolean(row.requires_comment),
    requires_part_number: Boolean(row.requires_part_number),
    supervisor_only: Boolean(row.supervisor_only),
    retired: Boolean(row.retired),
  };
}

/** Resolve a code plus its inherited rules (flags on a parent apply to children). */
export function resolveCode(db, version, code) {
  const row = db
    .prepare('SELECT * FROM reason_codes WHERE version = ? AND code = ?')
    .get(version, code);
  if (!row) return null;

  const chain = [row];
  let cursor = row;
  let guard = 0;
  while (cursor.parent_code && guard < 5) {
    cursor = db
      .prepare('SELECT * FROM reason_codes WHERE version = ? AND code = ?')
      .get(version, cursor.parent_code);
    if (!cursor) break;
    chain.push(cursor);
    guard += 1;
  }

  const rules = {
    code: row.code,
    label: row.label,
    parent_code: row.parent_code,
    parent_label: chain[1]?.label ?? null,
    group_label: row.group_label,
    requires_comment: chain.some((r) => r.requires_comment),
    requires_part_number: chain.some((r) => r.requires_part_number),
    supervisor_only: chain.some((r) => r.supervisor_only),
    retired: chain.some((r) => r.retired),
    version,
  };

  return rules;
}

export function isKnownVersion(db, version) {
  if (!Number.isInteger(version)) return false;
  return Boolean(
    db
      .prepare("SELECT 1 FROM taxonomy_versions WHERE version = ? AND status IN ('published', 'retired')")
      .get(version),
  );
}

export function getCodeMap(db, fromVersion, toVersion) {
  if (!Number.isInteger(fromVersion) || !Number.isInteger(toVersion)) return [];
  return db
    .prepare(
      `SELECT from_version, from_code, to_version, to_code
         FROM taxonomy_code_map
        WHERE from_version = ? AND to_version = ?
        ORDER BY from_code`,
    )
    .all(fromVersion, toVersion);
}

/**
 * Validate an operator's tag against the taxonomy version it was created under.
 *
 * Policy (DESIGN.md D1): a missing comment / part number never blocks capture.
 * It downgrades the tag to `tagged_incomplete`, which is still recorded and
 * counted as attributed, but lands in the supervisor review queue.
 */
export function validateTag(db, { version, code, comment, partNumber, role }) {
  const errors = [];
  const warnings = [];

  if (!isKnownVersion(db, version)) {
    return { ok: false, errors: [`unknown taxonomy version ${version}`], warnings, rules: null };
  }

  const rules = resolveCode(db, version, code);
  if (!rules) {
    return { ok: false, errors: [`unknown reason code '${code}' for taxonomy v${version}`], warnings, rules: null };
  }

  if (rules.retired) {
    errors.push(`reason code '${code}' is retired in v${version}`);
  }
  if (rules.supervisor_only && role === 'operator') {
    errors.push(`'${rules.label}' is supervisor-only`);
  }

  const trimmedComment = typeof comment === 'string' ? comment.trim() : '';
  const trimmedPart = typeof partNumber === 'string' ? partNumber.trim().toUpperCase() : '';

  if (rules.requires_comment && trimmedComment.length < 10) {
    warnings.push('comment of at least 10 characters required');
  }
  if (rules.requires_part_number && !/^PN-\d{5}$/.test(trimmedPart)) {
    warnings.push('part number in PN-##### format required');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    complete: errors.length === 0 && warnings.length === 0,
    rules,
  };
}
