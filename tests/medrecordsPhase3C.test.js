import test from 'node:test';
import assert from 'node:assert/strict';
import { createMedRecordsActivityRepository } from '../src/repositories/medrecords/medrecordsActivityRepository.js';
import { createMedRecordsActivityCalculationService } from '../src/services/medrecords/kpis/medrecordsActivityCalculationService.js';
import { createMedRecordsKpiCalculationService } from '../src/services/medrecords/kpis/medrecordsKpiCalculationService.js';
import { DEFAULT_PROVISIONAL_CONFIG } from '../src/services/medrecords/kpis/medrecordsConfigService.js';
import { MEDRECORDS_KPI_DEFINITIONS } from '../src/services/medrecords/kpis/medrecordsKpiDefinitions.js';

const SCOPE = {
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
  actorId: 'WFM-3C',
};

const POLICY = {
  enabled: true,
  accountId: 68,
  sourceTenant: 'sibs-medrecords.callcenterstudio.com',
};

test('3C.1: getDailyActivityStateBreakdown allocates cross-midnight and timezone-shifted durations accurately', async () => {
  const repo = createMedRecordsActivityRepository({ databaseName: 'pms_db' });
  const mockRows = [
    // Cross-midnight talking: 2026-11-10 23:50:00 + 1800s -> 600s on Nov 10, 1200s on Nov 11
    {
      activity_at: '2026-11-10 23:50:00',
      status_raw: 'talking',
      duration_seconds: 1800,
      is_duplicate_source_row: 0,
      historical_eligibility_status: 'VERIFIED',
    },
    // Duplicate row on Nov 10 (excluded from duration, counted in excluded_duplicate_rows)
    {
      activity_at: '2026-11-10 10:00:00',
      status_raw: 'available',
      duration_seconds: 300,
      is_duplicate_source_row: 1,
      historical_eligibility_status: 'VERIFIED',
    },
    // Cross-midnight logoff offline gap: 2026-11-10 23:55:00 + 600s -> 300s on Nov 10, 300s on Nov 11
    {
      activity_at: '2026-11-10 23:55:00',
      status_raw: 'logoff',
      duration_seconds: 600,
      is_duplicate_source_row: 0,
      historical_eligibility_status: 'VERIFIED',
    },
  ];
  const mockConn = {
    async query() {
      return [mockRows];
    },
  };

  const daily = await repo.getDailyActivityStateBreakdown(mockConn, SCOPE, {
    startInclusive: '2026-11-10 00:00:00',
    endExclusive: '2026-11-12 00:00:00',
  });

  assert.equal(daily.length, 2);
  assert.equal(daily[0].source_date, '2026-11-10');
  assert.equal(daily[0].accepted_non_dup_rows, 2);
  assert.equal(daily[0].excluded_duplicate_rows, 1);
  assert.equal(daily[0].talking_seconds, 600);
  assert.equal(daily[0].active_state_seconds, 600);
  assert.equal(daily[0].logoff_offline_gap_seconds, 300);

  // Nov 11 has 0 origin rows, but receives 1200s talking + 300s logoff spillover
  assert.equal(daily[1].source_date, '2026-11-11');
  assert.equal(daily[1].accepted_non_dup_rows, 0);
  assert.equal(daily[1].talking_seconds, 1200);
  assert.equal(daily[1].active_state_seconds, 1200);
  assert.equal(daily[1].logoff_offline_gap_seconds, 300);

  // Timezone-shifted slices (e.g. UTC-05:00 -> 05:00:00 boundary)
  const tzDaily = await repo.getDailyActivityStateBreakdown(mockConn, SCOPE, {
    startInclusive: '2026-11-10 05:00:00',
    endExclusive: '2026-11-12 05:00:00',
    daySlices: [
      { source_date: '2026-11-10', startInclusive: '2026-11-10 05:00:00', endExclusive: '2026-11-11 05:00:00' },
      { source_date: '2026-11-11', startInclusive: '2026-11-11 05:00:00', endExclusive: '2026-11-12 05:00:00' },
    ],
  });
  assert.equal(tzDaily.length, 1);
  assert.equal(tzDaily[0].source_date, '2026-11-10');
  assert.equal(tzDaily[0].talking_seconds, 1800);
});

test('3C.1: calculateAccountActivityKpis executes SEGMENTED_EFFECTIVE_DATED segments and segmented daily_breakdown', async () => {
  const cfgSeg1 = {
    ...DEFAULT_PROVISIONAL_CONFIG,
    configuration_version: 1,
    status: 'SUPERSEDED',
    approval_status: 'APPROVED',
    activity_classifications: {
      ...DEFAULT_PROVISIONAL_CONFIG.activity_classifications,
      shortbreak: { productivity: 'NON_PRODUCTIVE', aux_category: 'BREAK', break_category: true },
      lunch: { productivity: 'NON_PRODUCTIVE', aux_category: null, break_category: false },
      meeting: { productivity: 'PRODUCTIVE', aux_category: 'MEETING', break_category: false },
      training: { productivity: 'NON_PRODUCTIVE', aux_category: null, break_category: false },
    },
  };
  const cfgSeg2 = {
    ...DEFAULT_PROVISIONAL_CONFIG,
    configuration_version: 2,
    status: 'ACTIVE',
    approval_status: 'APPROVED',
    activity_classifications: {
      ...DEFAULT_PROVISIONAL_CONFIG.activity_classifications,
      shortbreak: { productivity: 'NON_PRODUCTIVE', aux_category: 'BREAK', break_category: true },
      lunch: { productivity: 'NON_PRODUCTIVE', aux_category: 'LUNCH', break_category: true },
      meeting: { productivity: 'PRODUCTIVE', aux_category: 'MEETING', break_category: false },
      training: { productivity: 'PRODUCTIVE', aux_category: 'TRAINING', break_category: false },
    },
  };

  const mockConfigService = {
    async resolveConfigurationForPeriod() {
      return {
        mode: 'SEGMENTED_EFFECTIVE_DATED',
        is_provisional_fallback: false,
        mixed_methodology: false,
        active_config: cfgSeg2,
        segments: [
          { start_date: '2026-11-01', end_date_exclusive: '2026-11-03', is_provisional_fallback: false, config: cfgSeg1 },
          { start_date: '2026-11-03', end_date_exclusive: '2026-11-05', is_provisional_fallback: false, config: cfgSeg2 },
        ],
      };
    },
  };

  const mockActivityRepo = {
    async getActivityStateAggregate(_pool, _scope, bounds) {
      if (bounds.startInclusive === '2026-11-01 00:00:00' && bounds.endExclusive === '2026-11-03 00:00:00') {
        return { accepted_non_dup_rows: 2, shortbreak_seconds: 300, lunch_seconds: 1800, meeting_seconds: 600, training_seconds: 900, active_state_seconds: 3600 };
      }
      if (bounds.startInclusive === '2026-11-03 00:00:00' && bounds.endExclusive === '2026-11-05 00:00:00') {
        return { accepted_non_dup_rows: 2, shortbreak_seconds: 400, lunch_seconds: 2000, meeting_seconds: 500, training_seconds: 1000, active_state_seconds: 3900 };
      }
      return { accepted_non_dup_rows: 4, shortbreak_seconds: 700, lunch_seconds: 3800, meeting_seconds: 1100, training_seconds: 1900, active_state_seconds: 7500 };
    },
    async getLiloMarkerEvents() { return []; },
    async getActivityCoverageMetadata() { return { completed_batches: 1 }; },
    async getDailyActivityStateBreakdown(_pool, _scope, bounds) {
      assert.equal(bounds.daySlices.length, 4);
      return [
        { source_date: '2026-11-01', accepted_non_dup_rows: 1, shortbreak_seconds: 300, lunch_seconds: 1800, meeting_seconds: 600, training_seconds: 900, active_state_seconds: 3600 },
        { source_date: '2026-11-03', accepted_non_dup_rows: 1, shortbreak_seconds: 400, lunch_seconds: 2000, meeting_seconds: 500, training_seconds: 1000, active_state_seconds: 3900 },
      ];
    },
  };

  const svc = createMedRecordsActivityCalculationService({
    pool: {},
    policy: POLICY,
    activityRepo: mockActivityRepo,
    configService: mockConfigService,
  });

  const res = await svc.calculateAccountActivityKpis({
    scope: SCOPE,
    period: { granularity: 'custom', startDate: '2026-11-01', endDate: '2026-11-04' },
    includeDailyBreakdown: true,
  });

  assert.equal(res.configuration.mode, 'SEGMENTED_EFFECTIVE_DATED');
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].configuration_version, 1);
  assert.equal(res.segments[0].configured_classifications.configured_break_seconds, 300);
  assert.equal(res.segments[0].configured_classifications.configured_productive_seconds, 600);
  assert.equal(res.segments[1].configuration_version, 2);
  assert.equal(res.segments[1].configured_classifications.configured_break_seconds, 2400);
  assert.equal(res.segments[1].configured_classifications.configured_productive_seconds, 1500);

  // Daily breakdown uses segment-specific configs per day
  assert.equal(res.daily_breakdown.length, 2);
  assert.equal(res.daily_breakdown[0].configured_classifications.configured_break_seconds, 300);
  assert.equal(res.daily_breakdown[1].configured_classifications.configured_break_seconds, 2400);
});

test('3C.2: Independent reference calculation matches all 44 registered MedRecords metrics', async () => {
  const allRegisteredKeys = Object.keys(MEDRECORDS_KPI_DEFINITIONS);
  assert.equal(allRegisteredKeys.length, 44);

  // Independent synthetic call dataset
  const rawCalls = [
    { call_direction: 'inbound', is_queued: 1, is_answered: 1, is_abandoned: 0, is_voicemail: 0, is_short_call: 0, call_seconds: 120 },
    { call_direction: 'inbound', is_queued: 1, is_answered: 1, is_abandoned: 0, is_voicemail: 0, is_short_call: 0, call_seconds: 0 },
    { call_direction: 'inbound', is_queued: 0, is_answered: 1, is_abandoned: 0, is_voicemail: 0, is_short_call: 0, call_seconds: 60 },
    { call_direction: 'outbound', is_queued: 0, is_answered: 1, is_abandoned: 0, is_voicemail: 0, is_short_call: 0, call_seconds: 180 },
    { call_direction: 'inbound', is_queued: 1, is_answered: 0, is_abandoned: 1, is_voicemail: 1, is_short_call: 0, call_seconds: 0 },
    { call_direction: 'inbound', is_queued: 1, is_answered: 0, is_abandoned: 1, is_voicemail: 0, is_short_call: 1, call_seconds: 0 },
    { call_direction: 'inbound', is_queued: 1, is_answered: 0, is_abandoned: 1, is_voicemail: 0, is_short_call: 0, call_seconds: 0 },
    { call_direction: 'inbound', is_queued: 0, is_answered: 0, is_abandoned: 0, is_voicemail: 1, is_short_call: 0, call_seconds: 0 },
  ];

  // Independent synthetic activity dataset (non-overlapping within 2026-11-10)
  const rawActivity = [
    { id: 1, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:00:00', status_raw: 'login', duration_seconds: 0, is_duplicate_source_row: 0 },
    { id: 2, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:00:00', status_raw: 'available', duration_seconds: 1000, is_duplicate_source_row: 0 },
    { id: 3, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:16:40', status_raw: 'ringing', duration_seconds: 25, is_duplicate_source_row: 0 },
    { id: 4, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:17:05', status_raw: 'talking', duration_seconds: 500, is_duplicate_source_row: 0 },
    { id: 5, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:25:25', status_raw: 'hold', duration_seconds: 40, is_duplicate_source_row: 0 },
    { id: 6, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:26:05', status_raw: 'wrapup', duration_seconds: 50, is_duplicate_source_row: 0 },
    { id: 7, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:26:55', status_raw: 'aftercallwork', duration_seconds: 200, is_duplicate_source_row: 0 },
    { id: 8, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:30:15', status_raw: 'dialing', duration_seconds: 30, is_duplicate_source_row: 0 },
    { id: 9, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:30:45', status_raw: 'shortbreak', duration_seconds: 900, is_duplicate_source_row: 0 },
    { id: 10, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:45:45', status_raw: 'lunch', duration_seconds: 3600, is_duplicate_source_row: 0 },
    { id: 11, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 09:45:45', status_raw: 'notanswering', duration_seconds: 15, is_duplicate_source_row: 0 },
    { id: 12, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 09:46:00', status_raw: 'meeting', duration_seconds: 600, is_duplicate_source_row: 0 },
    { id: 13, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 09:56:00', status_raw: 'training', duration_seconds: 1200, is_duplicate_source_row: 0 },
    { id: 14, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 10:16:00', status_raw: 'logoffstart', duration_seconds: 0, is_duplicate_source_row: 0 },
    { id: 15, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 10:16:00', status_raw: 'logoff', duration_seconds: 5000, is_duplicate_source_row: 0 },
    // Duplicate row that must be excluded
    { id: 16, sibs_id: '5643', agent_name_raw: 'Agent A', activity_at: '2026-11-10 08:17:05', status_raw: 'talking', duration_seconds: 500, is_duplicate_source_row: 1 },
  ];

  // Independent reference calculations directly from rawCalls and rawActivity
  const answered = rawCalls.filter((c) => c.is_answered === 1);
  const inboundAnswered = answered.filter((c) => c.call_direction === 'inbound');
  const outboundAnswered = answered.filter((c) => c.call_direction === 'outbound');
  const positiveAnswered = answered.filter((c) => c.call_seconds > 0);

  const nonDupAct = rawActivity.filter((r) => r.is_duplicate_source_row === 0);
  const sumState = (st) => nonDupAct.filter((r) => r.status_raw === st).reduce((s, r) => s + r.duration_seconds, 0);
  const countState = (st) => nonDupAct.filter((r) => r.status_raw === st).length;

  const expectedByKey = {
    'medrecords.call_volume.total': rawCalls.length,
    'medrecords.call_volume.inbound': rawCalls.filter((c) => c.call_direction === 'inbound').length,
    'medrecords.call_volume.outbound': rawCalls.filter((c) => c.call_direction === 'outbound').length,
    'medrecords.call_volume.inbound_queued': rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 1).length,
    'medrecords.call_volume.all_queued': rawCalls.filter((c) => c.is_queued === 1).length,
    'medrecords.call_volume.inbound_non_queued': rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 0).length,
    'medrecords.handled_calls.all_answered': answered.length,
    'medrecords.handled_calls.inbound_answered': inboundAnswered.length,
    'medrecords.handled_calls.outbound_answered': outboundAnswered.length,
    'medrecords.handled_calls.positive_duration_answered': positiveAnswered.length,
    'medrecords.handled_calls.zero_duration_answered': answered.filter((c) => c.call_seconds === 0).length,
    'medrecords.abandoned_calls.all_flagged': rawCalls.filter((c) => c.is_abandoned === 1).length,
    'medrecords.abandoned_calls.queued_with_voicemail': rawCalls.filter((c) => c.is_abandoned === 1 && c.is_voicemail === 1).length,
    'medrecords.abandoned_calls.queued_without_voicemail': rawCalls.filter((c) => c.is_abandoned === 1 && !c.is_voicemail).length,
    'medrecords.abandoned_calls.short_abandoned': rawCalls.filter((c) => c.is_abandoned === 1 && c.is_short_call === 1).length,
    'medrecords.abandoned_calls.excluding_voicemail_and_short': rawCalls.filter((c) => c.is_abandoned === 1 && !c.is_voicemail && !c.is_short_call).length,
    'medrecords.voicemail.total': rawCalls.filter((c) => c.is_voicemail === 1).length,
    'medrecords.voicemail.non_queued_inbound': rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 0 && c.is_voicemail === 1).length,
    'medrecords.aht.call_duration': Number((answered.reduce((s, c) => s + c.call_seconds, 0) / answered.length).toFixed(2)),
    'medrecords.aht.call_duration_inbound': Number((inboundAnswered.reduce((s, c) => s + c.call_seconds, 0) / inboundAnswered.length).toFixed(2)),
    'medrecords.aht.call_duration_outbound': Number((outboundAnswered.reduce((s, c) => s + c.call_seconds, 0) / outboundAnswered.length).toFixed(2)),
    'medrecords.aht.call_duration_positive': Number((positiveAnswered.reduce((s, c) => s + c.call_seconds, 0) / positiveAnswered.length).toFixed(2)),
    'medrecords.lilo.session_count': 1,
    'medrecords.lilo.reconstructed_session_seconds': (Date.parse('2026-11-10T10:16:00Z') - Date.parse('2026-11-10T08:00:00Z')) / 1000,
    'medrecords.lilo.active_state_seconds': nonDupAct.filter((r) => r.status_raw !== 'logoff').reduce((s, r) => s + r.duration_seconds, 0),
    'medrecords.lilo.offline_gap_seconds': sumState('logoff'),
    'medrecords.break.short_break_seconds': sumState('shortbreak'),
    'medrecords.break.short_break_count': countState('shortbreak'),
    'medrecords.break.lunch_seconds': sumState('lunch'),
    'medrecords.break.lunch_count': countState('lunch'),
    'medrecords.break.total_break_seconds': sumState('shortbreak') + sumState('lunch'),
    'medrecords.aux.productive_approved_candidate_seconds': sumState('shortbreak') + sumState('meeting') + sumState('training'),
    'medrecords.aux.all_non_call_candidate_seconds': sumState('shortbreak') + sumState('lunch') + sumState('meeting') + sumState('training') + sumState('notanswering'),
    'medrecords.aux.non_break_aux_candidate_seconds': sumState('meeting') + sumState('training') + sumState('notanswering'),
    'medrecords.state.available_seconds': sumState('available'),
    'medrecords.state.talking_seconds': sumState('talking'),
    'medrecords.state.ringing_seconds': sumState('ringing'),
    'medrecords.state.dialing_seconds': sumState('dialing'),
    'medrecords.state.hold_seconds': sumState('hold'),
    'medrecords.state.wrapup_seconds': sumState('wrapup'),
    'medrecords.state.aftercallwork_seconds': sumState('aftercallwork'),
    'medrecords.state.notanswering_seconds': sumState('notanswering'),
    'medrecords.state.meeting_seconds': sumState('meeting'),
    'medrecords.state.training_seconds': sumState('training'),
  };

  assert.deepEqual(Object.keys(expectedByKey).sort(), [...allRegisteredKeys].sort());

  const callSvc = createMedRecordsKpiCalculationService({
    pool: {},
    policy: POLICY,
    kpiRepo: {
      async getCallMetricsAggregate() {
        return {
          total_calls: rawCalls.length,
          inbound_calls: rawCalls.filter((c) => c.call_direction === 'inbound').length,
          outbound_calls: rawCalls.filter((c) => c.call_direction === 'outbound').length,
          inbound_queued_calls: rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 1).length,
          all_queued_calls: rawCalls.filter((c) => c.is_queued === 1).length,
          inbound_non_queued_calls: rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 0).length,
          answered_calls: answered.length,
          inbound_answered_calls: inboundAnswered.length,
          outbound_answered_calls: outboundAnswered.length,
          positive_duration_answered_calls: positiveAnswered.length,
          zero_duration_answered_calls: answered.filter((c) => c.call_seconds === 0).length,
          abandoned_calls: rawCalls.filter((c) => c.is_abandoned === 1).length,
          queued_abandoned_voicemail_calls: rawCalls.filter((c) => c.is_abandoned === 1 && c.is_voicemail === 1).length,
          queued_abandoned_no_voicemail_calls: rawCalls.filter((c) => c.is_abandoned === 1 && !c.is_voicemail).length,
          short_abandoned_calls: rawCalls.filter((c) => c.is_abandoned === 1 && c.is_short_call === 1).length,
          queued_abandoned_no_vm_no_short_calls: rawCalls.filter((c) => c.is_abandoned === 1 && !c.is_voicemail && !c.is_short_call).length,
          voicemail_calls: rawCalls.filter((c) => c.is_voicemail === 1).length,
          non_queued_voicemail_calls: rawCalls.filter((c) => c.call_direction === 'inbound' && c.is_queued === 0 && c.is_voicemail === 1).length,
          sum_call_seconds_answered: answered.reduce((s, c) => s + c.call_seconds, 0),
          sum_call_seconds_inbound_answered: inboundAnswered.reduce((s, c) => s + c.call_seconds, 0),
          sum_call_seconds_outbound_answered: outboundAnswered.reduce((s, c) => s + c.call_seconds, 0),
          sum_call_seconds_positive_answered: positiveAnswered.reduce((s, c) => s + c.call_seconds, 0),
        };
      },
      async getCoverageMetadata() { return { completed_batches: 1 }; },
    },
  });

  const actSvc = createMedRecordsActivityCalculationService({
    pool: {},
    policy: POLICY,
    activityRepo: {
      async getActivityStateAggregate() {
        return {
          accepted_non_dup_rows: nonDupAct.length,
          excluded_duplicate_rows: 1,
          excluded_duplicate_seconds: 500,
          active_state_seconds: nonDupAct.filter((r) => r.status_raw !== 'logoff').reduce((s, r) => s + r.duration_seconds, 0),
          logoff_offline_gap_seconds: sumState('logoff'),
          available_seconds: sumState('available'),
          talking_seconds: sumState('talking'),
          ringing_seconds: sumState('ringing'),
          wrapup_seconds: sumState('wrapup'),
          aftercallwork_seconds: sumState('aftercallwork'),
          dialing_seconds: sumState('dialing'),
          shortbreak_seconds: sumState('shortbreak'),
          shortbreak_count: countState('shortbreak'),
          lunch_seconds: sumState('lunch'),
          lunch_count: countState('lunch'),
          notanswering_seconds: sumState('notanswering'),
          hold_seconds: sumState('hold'),
          meeting_seconds: sumState('meeting'),
          training_seconds: sumState('training'),
          login_count: countState('login'),
          logoffstart_count: countState('logoffstart'),
          logoff_count: countState('logoff'),
        };
      },
      async getLiloMarkerEvents() {
        return nonDupAct.filter((r) => ['login', 'logoffstart', 'logoff'].includes(r.status_raw));
      },
      async getActivityCoverageMetadata() { return { completed_batches: 1 }; },
    },
  });

  const callRes = await callSvc.calculateAccountCallKpis({
    scope: SCOPE,
    period: { granularity: 'daily', date: '2026-11-10' },
  });
  const actRes = await actSvc.calculateAccountActivityKpis({
    scope: SCOPE,
    period: { granularity: 'daily', date: '2026-11-10' },
  });

  const actualMetrics = {};
  const collect = (obj) => {
    for (const v of Object.values(obj)) {
      if (v && typeof v === 'object') {
        if (typeof v.metric_key === 'string') {
          actualMetrics[v.metric_key] = v;
        } else {
          collect(v);
        }
      }
    }
  };
  collect({
    call_volume: callRes.call_volume,
    handled_calls: callRes.handled_calls,
    abandoned_calls: callRes.abandoned_calls,
    voicemail: callRes.voicemail,
    aht: callRes.aht,
    lilo: actRes.lilo,
    breaks: actRes.breaks,
    aux_candidates: actRes.aux_candidates,
    states: actRes.states,
  });

  for (const key of allRegisteredKeys) {
    assert.ok(actualMetrics[key], `Missing metric output for ${key}`);
    assert.equal(actualMetrics[key].value, expectedByKey[key], `Mismatch on ${key}`);
  }
});
