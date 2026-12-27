export const IN_PLACE_COMPACT_PENDING_TTL_MS = 30 * 60 * 1000;

export function hasPendingSentCompact({
  state,
  conversationId = '',
  checkpointCount = 0,
  nowMs = Date.now(),
} = {}) {
  if (!conversationId) return false;
  const pending = state?.inPlaceCompactPending?.[conversationId];
  if (!pending || typeof pending !== 'object') return false;
  const sentAt = Number(pending.sentAt) || 0;
  if (sentAt <= 0 || (nowMs - sentAt) >= IN_PLACE_COMPACT_PENDING_TTL_MS) return false;
  const baseCp = Number(pending.baselineCheckpointCount);
  const curCp = Number(checkpointCount) || 0;
  return !Number.isFinite(baseCp) || curCp <= baseCp;
}

export function evaluateHandoff({
  conversationId = '',
  rootConversationId = '',
  invocationNum = 0,
  lastUserInput = '',
  hasAttachment = false,
  attachmentPaths = [],
  config,
  metrics,
  state,
  accountAnchorMs = 0,
  accountCacheCold = false,
  nowMs = Date.now(),
} = {}) {
  if (!config?.enabled) {
    return { shouldHandoff: false, reason: 'disabled' };
  }
  if (conversationId && state?.internalHelpers?.[conversationId]) {
    return { shouldHandoff: false, reason: 'internal_helper' };
  }
  const compactingAt = conversationId ? Number(state?.inPlaceCompacting?.[conversationId]) || 0 : 0;
  if (compactingAt > 0 && (nowMs - compactingAt) < 180000) {
    return { shouldHandoff: false, reason: 'in_place_compacting' };
  }
  if (rootConversationId && conversationId && conversationId !== rootConversationId) {
    return { shouldHandoff: false, reason: 'subagent' };
  }
  if (Number(invocationNum) > 0) {
    return { shouldHandoff: false, reason: 'mid_turn' };
  }
  if (typeof lastUserInput === 'string' && lastUserInput.trim().startsWith('/')) {
    return { shouldHandoff: false, reason: 'slash_command' };
  }
  if (hasAttachment && (!Array.isArray(attachmentPaths) || attachmentPaths.length === 0)) {
    return { shouldHandoff: false, reason: 'has_attachment' };
  }
  if (state?.handoffTargets?.[conversationId] && (metrics?.plannerStepCount || 0) === 0) {
    return { shouldHandoff: false, reason: 'handoff_target_first_turn' };
  }
  if (!metrics || !metrics.plannerStepCount || !metrics.lastAssistantTimestampMs) {
    return { shouldHandoff: false, reason: 'no_prior_model_step' };
  }

  const contextTokens = Number(metrics.contextTokens) || 0;
  const hotLimitTokens = Number(config.hotMaxContextK) * 1000;
  const coldMinTokens = Number(config.coldMinContextK) * 1000;
  const coldIdleMinutes = Number(config.coldIdleMinutes);

  const prior = state?.handedOff?.[conversationId] || null;
  const ownAnchorMs = Number(accountAnchorMs) > 0 ? Number(accountAnchorMs) : metrics.lastAssistantTimestampMs;
  const anchorMs = prior
    ? Math.max(ownAnchorMs, Number(prior.handedOffAt) || 0)
    : ownAnchorMs;
  const elapsedMinutes = Math.max(0, (nowMs - anchorMs) / 60000);
  const effectiveIdleMinutes = accountCacheCold ? Math.max(coldIdleMinutes, elapsedMinutes) : elapsedMinutes;

  if (prior) {
    if (effectiveIdleMinutes >= coldIdleMinutes && contextTokens >= coldMinTokens) {
      return {
        shouldHandoff: true,
        triggerType: 'cold',
        contextTokens,
        idleMinutes: effectiveIdleMinutes,
      };
    }
    return {
      shouldHandoff: false,
      reason: 'already_handed_off_stay',
      contextTokens,
      idleMinutes: effectiveIdleMinutes,
    };
  }

  if (effectiveIdleMinutes >= coldIdleMinutes && contextTokens >= coldMinTokens) {
    return {
      shouldHandoff: true,
      triggerType: 'cold',
      contextTokens,
      idleMinutes: effectiveIdleMinutes,
    };
  }

  if (contextTokens >= hotLimitTokens) {
    return {
      shouldHandoff: true,
      triggerType: 'hot',
      contextTokens,
      idleMinutes: effectiveIdleMinutes,
    };
  }

  return {
    shouldHandoff: false,
    reason: 'below_threshold',
    contextTokens,
    idleMinutes: effectiveIdleMinutes,
  };
}

export function evaluateStopCompact({
  conversationId = '',
  rootConversationId = '',
  terminationReason = '',
  fullyIdle = true,
  config,
  metrics,
  state,
  accountAnchorMs = 0,
  accountCacheCold = false,
  nowMs = Date.now(),
} = {}) {
  if (!config?.enabled) {
    return { shouldCompact: false, reason: 'disabled' };
  }
  if (!config?.nativeCompact) {
    return { shouldCompact: false, reason: 'native_compact_disabled' };
  }
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') {
    return { shouldCompact: false, reason: 'non_normal_stop' };
  }
  if (fullyIdle === false) {
    return { shouldCompact: false, reason: 'not_fully_idle' };
  }
  if (conversationId && state?.internalHelpers?.[conversationId]) {
    return { shouldCompact: false, reason: 'internal_helper' };
  }
  const compactingAt = conversationId ? Number(state?.inPlaceCompacting?.[conversationId]) || 0 : 0;
  if (compactingAt > 0 && (nowMs - compactingAt) < 180000) {
    return { shouldCompact: false, reason: 'in_place_compacting' };
  }
  if (hasPendingSentCompact({
    state,
    conversationId,
    checkpointCount: metrics?.checkpointCount || 0,
    nowMs,
  })) {
    return { shouldCompact: false, reason: 'compact_already_sent' };
  }
  if (rootConversationId && conversationId && conversationId !== rootConversationId) {
    return { shouldCompact: false, reason: 'subagent' };
  }
  if (!metrics || !metrics.plannerStepCount || !metrics.lastAssistantTimestampMs) {
    return { shouldCompact: false, reason: 'no_prior_model_step' };
  }
  if (metrics.hasFreshCheckpoint) {
    return { shouldCompact: false, reason: 'fresh_checkpoint' };
  }
  const latestText = typeof metrics.latestUserInput?.text === 'string' ? metrics.latestUserInput.text.trim() : '';
  if (latestText.startsWith('/compact')) {
    return { shouldCompact: false, reason: 'already_compact_command' };
  }

  const contextTokens = Number(metrics.contextTokens) || 0;
  const hotLimitTokens = Number(config.hotMaxContextK) * 1000;
  const coldIdleMinutes = Number(config.coldIdleMinutes);
  const anchorMs = Number(accountAnchorMs) > 0 ? Number(accountAnchorMs) : metrics.lastAssistantTimestampMs;
  const elapsedMinutes = Math.max(0, (nowMs - anchorMs) / 60000);
  const idleMinutes = accountCacheCold ? Math.max(coldIdleMinutes, elapsedMinutes) : elapsedMinutes;

  if (idleMinutes >= coldIdleMinutes) {
    return { shouldCompact: false, reason: 'cold_cache' };
  }
  if (contextTokens >= hotLimitTokens) {
    return {
      shouldCompact: true,
      triggerType: 'hot',
      contextTokens,
      idleMinutes,
    };
  }
  return {
    shouldCompact: false,
    reason: 'below_threshold',
    contextTokens,
    idleMinutes,
  };
}

export function evaluatePostInvocationCompact({
  conversationId = '',
  rootConversationId = '',
  config,
  metrics,
  state,
  accountAnchorMs = 0,
  accountCacheCold = false,
  nowMs = Date.now(),
} = {}) {
  if (metrics?.latestPlannerHasToolCalls) {
    return { shouldCompact: false, reason: 'has_tool_calls' };
  }
  if (metrics?.hasRunningSteps) {
    return { shouldCompact: false, reason: 'running_steps' };
  }
  return evaluateStopCompact({
    conversationId,
    rootConversationId,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    config,
    metrics,
    state,
    accountAnchorMs,
    accountCacheCold,
    nowMs,
  });
}

export function classifyTriggerType({ idleMinutes = 0, config } = {}) {
  return Number(idleMinutes) >= Number(config?.coldIdleMinutes || 45) ? 'cold' : 'hot';
}

export function shouldEmitFallbackReminder({
  conversationId = '',
  lastAssistantTimestampMs = 0,
  state,
  coldIdleMinutes = 45,
  nowMs = Date.now(),
} = {}) {
  const prior = state?.reminded?.[conversationId];
  if (!prior || !prior.remindedAt) return true;
  const anchorMs = Math.max(Number(lastAssistantTimestampMs) || 0, Number(prior.remindedAt) || 0);
  const elapsedMin = Math.max(0, (nowMs - anchorMs) / 60000);
  return elapsedMin >= Number(coldIdleMinutes);
}
