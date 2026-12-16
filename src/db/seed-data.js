/**
 * Canonical seed data for Unit-2, transcribed from the candidate brief.
 *
 * Taxonomy rule flags are declared on the row they apply to and inherited by
 * children at evaluation time (see src/domain/taxonomy.js):
 *   - requires_comment     : a comment of at least 10 chars is needed
 *   - requires_part_number : a PN-##### part number is needed
 *   - supervisor_only      : operators never see the code
 */

export const PLANT = { id: 'UNIT-2', name: 'Unit-2' };

export const CELLS = [
  { id: 'C1', name: 'Cell 1', machines: ['M01', 'M02', 'M03', 'M04'], tablet: 'TAB-C1', wifi: 'good' },
  { id: 'C2', name: 'Cell 2', machines: ['M05', 'M06', 'M07', 'M08'], tablet: 'TAB-C2', wifi: 'poor' },
  { id: 'C3', name: 'Cell 3', machines: ['M09', 'M10', 'M11', 'M12'], tablet: 'TAB-C3', wifi: 'good' },
  { id: 'C4', name: 'Cell 4', machines: ['M13', 'M14', 'M15', 'M16'], tablet: 'TAB-C4', wifi: 'good' },
  { id: 'C5', name: 'Cell 5', machines: ['M17', 'M18', 'M19', 'M20'], tablet: 'TAB-C5', wifi: 'poor' },
  { id: 'C6', name: 'Cell 6', machines: ['M21', 'M22', 'M23', 'M24'], tablet: 'TAB-C6', wifi: 'good' },
];

export const USERS = [
  { id: 'u-ravi', name: 'Ravi', role: 'operator', pin: '1111' },
  { id: 'u-meena', name: 'Meena', role: 'operator', pin: '2222' },
  { id: 'u-karthik', name: 'Karthik', role: 'operator', pin: '3333' },
  { id: 'u-anitha', name: 'Anitha', role: 'supervisor', pin: '4444' },
  { id: 'u-suresh', name: 'Suresh', role: 'manager', pin: '5555' },
];

export const TAXONOMY_V3 = {
  version: 3,
  status: 'published',
  // v3 is the baseline the shop is already running on when the shift starts.
  effectiveAtIst: '2026-11-10T06:00:00+05:30',
  notes: 'v3: 9 reasons, 32 sub-reasons. v1 lacked "No production planned"; v2 renamed "Operator absent" to "Waiting for people" and added sub-reasons.',
  codes: [
    {
      code: 'breakdown',
      label: 'Machine breakdown',
      children: [
        { code: 'breakdown.mechanical', label: 'Mechanical fault' },
        { code: 'breakdown.electrical', label: 'Electrical fault' },
        { code: 'breakdown.hydraulic', label: 'Hydraulic / coolant' },
        { code: 'breakdown.spindle', label: 'Spindle / axis' },
        { code: 'breakdown.controller', label: 'Controller / software', requiresComment: true },
      ],
    },
    {
      code: 'tooling',
      label: 'Tooling',
      children: [
        { code: 'tooling.scheduled', label: 'Scheduled tool change' },
        { code: 'tooling.broken', label: 'Tool broken', requiresComment: true },
        { code: 'tooling.offset', label: 'Tool offset adj' },
        { code: 'tooling.room', label: 'Waiting for tool room' },
      ],
    },
    {
      code: 'changeover',
      label: 'Changeover / setup',
      children: [
        { code: 'changeover.new_job', label: 'New job setup' },
        { code: 'changeover.fixture', label: 'Fixture change' },
        { code: 'changeover.program', label: 'Program loading & first-piece' },
      ],
    },
    {
      code: 'material',
      label: 'Waiting for material',
      requiresPartNumber: true,
      children: [
        { code: 'material.raw', label: 'Raw material unavailable' },
        { code: 'material.fixtures', label: 'Fixtures / gauges' },
        { code: 'material.quality', label: 'Quality clearance' },
        { code: 'material.location', label: 'Wrong location' },
      ],
    },
    {
      code: 'people',
      label: 'Waiting for people',
      children: [
        { code: 'people.operator_absent', label: 'Operator absent' },
        { code: 'people.supervisor', label: 'Waiting for supervisor / maintenance / programmer' },
      ],
    },
    {
      code: 'program',
      label: 'Program / drawing',
      requiresComment: true,
      children: [
        { code: 'program.drawing', label: 'Drawing missing / wrong rev' },
        { code: 'program.error', label: 'Program error' },
        { code: 'program.customer', label: 'Customer approval' },
      ],
    },
    {
      code: 'quality_safety',
      label: 'Quality hold / Safety',
      requiresComment: true,
      children: [
        { code: 'quality_safety.first_piece', label: '1st-piece inspection', groupLabel: 'Quality' },
        { code: 'quality_safety.inspector_hold', label: 'Inspector hold', groupLabel: 'Quality' },
        { code: 'quality_safety.rework', label: 'Rework', groupLabel: 'Quality' },
        { code: 'quality_safety.near_miss', label: 'Near miss', groupLabel: 'Safety' },
        { code: 'quality_safety.injury', label: 'Injury', groupLabel: 'Safety' },
        { code: 'quality_safety.inspection', label: 'Safety inspection', groupLabel: 'Safety' },
      ],
    },
    {
      code: 'breaks',
      label: 'Breaks',
      children: [
        { code: 'breaks.meal', label: 'Tea / meal break' },
        { code: 'breaks.handover', label: 'Shift handover' },
        { code: 'breaks.briefing', label: 'Safety briefing' },
      ],
    },
    {
      code: 'planned',
      label: 'Planned maint / No prod',
      supervisorOnly: true,
      children: [
        { code: 'planned.pm', label: 'PM / calibration / cleaning' },
        { code: 'planned.no_order', label: 'No order / holiday / trial run' },
      ],
    },
  ],
};

/** Sample machine-feed stops, verbatim times from the brief (IST). */
export const SAMPLE_STOPS = [
  { stop_id: 'S-1001', machine: 'M01', start: '2026-11-10T06:12:00+05:30', end: '2026-11-10T06:31:00+05:30' },
  { stop_id: 'S-1003', machine: 'M05', start: '2026-11-10T13:40:00+05:30', end: '2026-11-10T14:25:00+05:30' },
  { stop_id: 'S-1004', machine: 'M05', start: '2026-11-10T14:25:00+05:30', end: '2026-11-10T14:40:00+05:30' },
  { stop_id: 'S-1005', machine: 'M09', start: '2026-11-10T21:30:00+05:30', end: '2026-11-10T22:30:00+05:30' },
  { stop_id: 'S-1006', machine: 'M09', start: '2026-11-10T22:50:00+05:30', end: null },
  { stop_id: 'S-1007', machine: 'M13', start: '2026-11-11T05:40:00+05:30', end: '2026-11-11T06:20:00+05:30' },
  { stop_id: 'S-1008', machine: 'M21', start: '2026-11-10T10:00:00+05:30', end: '2026-11-10T10:03:00+05:30' },
  { stop_id: 'S-1009', machine: 'M21', start: '2026-11-10T10:03:00+05:30', end: '2026-11-10T10:41:00+05:30' },
];
