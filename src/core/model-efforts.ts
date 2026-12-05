// Accepted by the gateway in smoke tests. Acceptance alone does not establish internal reasoning behavior.
export const KNOWN_DSH_MODEL_EFFORTS: Record<string, readonly string[]> = {
  'deepseek-v4.1-flash': ['low', 'medium', 'high', 'max'],
  'minimax-m4': ['low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3.1-pro': ['low', 'medium', 'high', 'max'],
  'glm-5.3-flash': ['low', 'medium', 'high', 'xhigh', 'max'],
  'step-5': ['low', 'medium', 'high', 'xhigh', 'max'],
};

const EFFORT_LADDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function clampDshEffort(model: string, effort: string): string {
  const key = model.trim().toLowerCase();
  const requested = effort.trim().toLowerCase();
  if (!requested || !Object.hasOwn(KNOWN_DSH_MODEL_EFFORTS, key)) return requested;
  const supported = KNOWN_DSH_MODEL_EFFORTS[key];
  if (supported.includes(requested)) return requested;
  const rank = EFFORT_LADDER.indexOf(requested);
  return supported.find(level => EFFORT_LADDER.indexOf(level) > rank) ?? supported[supported.length - 1];
}
