const CONVERSATION_SERVICE = 'product.v1.ConversationService';
const LANGUAGE_SERVER_SERVICE = 'exa.language_server_pb.LanguageServerService';
export const HIDDEN_MENTION_TAG = 'proactive_chat';

export function extractAvailableModels(userStatus) {
  const cfgData = userStatus?.cascadeModelConfigData;
  const rawConfigs = Array.isArray(cfgData?.clientModelConfigs) ? cfgData.clientModelConfigs : [];
  if (rawConfigs.length === 0) return [];

  const byLabel = new Map();
  const orderedAll = [];
  for (const item of rawConfigs) {
    if (!item || typeof item !== 'object' || item.disabled === true) continue;
    const id = (typeof item.modelId === 'string' && item.modelId.trim())
      || (typeof item.modelOrAlias?.model === 'string' && item.modelOrAlias.model.trim())
      || (typeof item.modelOrAlias?.alias === 'string' && item.modelOrAlias.alias.trim())
      || '';
    if (!id) continue;
    const label = (typeof item.label === 'string' && item.label.trim()) || id;
    const entry = { id, label };
    if (!byLabel.has(label)) byLabel.set(label, entry);
    orderedAll.push(entry);
  }

  const out = [];
  const seenIds = new Set();
  const push = (entry) => {
    if (!entry || seenIds.has(entry.id)) return;
    seenIds.add(entry.id);
    out.push(entry);
  };

  const sorts = Array.isArray(cfgData?.clientModelSorts) ? cfgData.clientModelSorts : [];
  for (const sort of sorts) {
    const groups = Array.isArray(sort?.groups) ? sort.groups : [];
    for (const group of groups) {
      const labels = Array.isArray(group?.modelLabels) ? group.modelLabels : [];
      for (const lbl of labels) {
        if (typeof lbl === 'string' && byLabel.has(lbl)) {
          push(byLabel.get(lbl));
        }
      }
    }
  }
  for (const entry of orderedAll) {
    push(entry);
  }
  return out;
}

export function createConversationClient({
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
} = {}) {
  async function rpc(method, body, service = CONVERSATION_SERVICE) {
    if (!lsAddress || !csrfToken) {
      throw new Error('Missing language server address or CSRF token');
    }
    const url = `http://${lsAddress}/${service}/${method}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = {};
    if (text.trim()) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
    }
    if (!res.ok) {
      const msg = json?.message || json?.error || `HTTP ${res.status}`;
      const err = new Error(`${service}/${method} failed: ${msg}`);
      err.status = res.status;
      err.code = typeof json?.code === 'string' ? json.code : '';
      throw err;
    }
    return json;
  }

  return {
    async getConversation(conversationId) {
      const res = await rpc('GetConversation', { conversationId });
      return res?.conversation || res;
    },
    async listConversations({ parentConversationId, projectId, tags, includeArchived, pageSize, pageToken } = {}) {
      const payload = {};
      if (typeof parentConversationId === 'string') payload.parentConversationId = parentConversationId;
      if (typeof projectId === 'string' && projectId) payload.projectId = projectId;
      if (Array.isArray(tags) && tags.length > 0) payload.tags = tags;
      if (typeof includeArchived === 'boolean') payload.includeArchived = includeArchived;
      if (Number.isFinite(Number(pageSize)) && Number(pageSize) > 0) payload.pageSize = Math.min(100, Math.floor(Number(pageSize)));
      if (typeof pageToken === 'string' && pageToken) payload.pageToken = pageToken;
      const res = await rpc('ListConversations', payload);
      return {
        conversations: Array.isArray(res?.conversations) ? res.conversations : [],
        nextPageToken: typeof res?.nextPageToken === 'string' ? res.nextPageToken : '',
      };
    },
    async createConversation({ projectId = '', environmentId = '', title = '', model = '', tags = [], prompt = '' } = {}) {
      const payload = {};
      if (projectId) {
        payload.projectId = projectId;
        if (environmentId) payload.environmentId = environmentId;
      }
      if (title) payload.title = title;
      if (model && String(model).trim().toLowerCase() !== 'auto') {
        payload.model = String(model).trim();
      }
      if (Array.isArray(tags) && tags.length > 0) {
        payload.tags = tags;
      }
      if (prompt) {
        payload.prompt = [{ text: prompt }];
      }
      const res = await rpc('CreateConversation', payload);
      return res?.conversation || res;
    },
    async updateConversationAnnotations(conversationId, annotations) {
      const res = await rpc('UpdateConversation', {
        conversationId,
        annotations: annotations || {},
      });
      return res?.conversation || res;
    },
    async archiveConversation(conversationId, { hideFromMentions = true, title = '' } = {}) {
      const annotations = { archived: true };
      const cleanTitle = typeof title === 'string' ? title.trim() : '';
      if (cleanTitle) {
        annotations.title = cleanTitle;
      }
      if (!hideFromMentions) {
        return this.updateConversationAnnotations(conversationId, annotations);
      }
      let existingTags = [];
      try {
        const conv = await this.getConversation(conversationId);
        if (Array.isArray(conv?.annotations?.tags)) {
          existingTags = conv.annotations.tags.filter((t) => typeof t === 'string' && t.trim());
        }
      } catch {}
      annotations.tags = existingTags.includes(HIDDEN_MENTION_TAG)
        ? existingTags
        : [...existingTags, HIDDEN_MENTION_TAG];
      return this.updateConversationAnnotations(conversationId, annotations);
    },
    async deleteConversation(conversationId) {
      return rpc('DeleteConversation', { conversationId });
    },
    async getAuthStatus() {
      const res = await rpc('GetAuthStatus', {}, LANGUAGE_SERVER_SERVICE);
      return res?.authResult || null;
    },
    async getUserStatus() {
      const res = await rpc('GetUserStatus', {}, LANGUAGE_SERVER_SERVICE);
      return res?.userStatus || null;
    },
    async listAvailableModels() {
      const status = await this.getUserStatus();
      return extractAvailableModels(status);
    },
    async retrieveUserQuotaSummary() {
      const res = await rpc('RetrieveUserQuotaSummary', {}, LANGUAGE_SERVER_SERVICE);
      return res?.response || null;
    },
  };
}
