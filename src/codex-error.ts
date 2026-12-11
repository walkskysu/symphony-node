import { SymphonyError } from './types.js';

const permanent = new Set(['model_not_found', 'model_not_in_accessible_catalog', 'unsupported_model',
  'invalid_model', 'model_not_supported', 'invalid_api_key', 'unsupported_parameter', 'invalid_configuration']);

export function codexError(error: any, category: 'turn_failed' | 'response_error', secrets: string[] = []) {
  const raw = typeof error?.message === 'string' ? error.message.trim() : '';
  let envelope;
  try { envelope = JSON.parse(raw); } catch { /* Plain text from app-server. */ }
  const detail = envelope?.error ?? envelope ?? error;
  const code = typeof detail?.code === 'string' ? detail.code : '';
  const reason = typeof detail?.subreason === 'string' ? detail.subreason : '';
  const message = typeof detail?.message === 'string' ? detail.message : envelope ? '' : raw;
  const paused = permanent.has(code) || permanent.has(reason)
    || /\bmodel_not_found\b|\bmodel_not_in_accessible_catalog\b|\bmodel (?:is (?:not supported|unavailable for (?:your|this) account)|does not exist)|\binvalid api key\b/i.test(message);
  const status = envelope?.status;
  let text = [Number.isInteger(status) ? `HTTP ${status}` : '', code, reason, message].filter(Boolean).join(' · ');
  for (const name of secrets) {
    const value = process.env[name];
    if (value) text = text.replaceAll(value, '[redacted]');
  }
  text = text.replace(/(?:authorization\s*:\s*|(?:bearer|basic)\s+)[^\r\n]+/gi, '[redacted]')
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_)[\w-]+/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1?[redacted]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 1500);
  return new SymphonyError(paused ? 'codex_config_error' : category,
    text || (category === 'turn_failed' ? 'Codex turn failed without error details' : 'App-server rejected request'));
}
