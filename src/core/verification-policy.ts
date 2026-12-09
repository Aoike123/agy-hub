import type { PromptLang, RuleVerifyMode, SandboxMode, VerificationPolicy } from './types.js';

export const HOST_VERIFICATION_RULES: Record<Exclude<VerificationPolicy, 'off'>, Record<PromptLang, string>> = {
  minimal: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；实现 worker 默认只跑指定的局部检查（或 verify="none" 直接交卷），禁止顺手堆砌防御性单测或跑全仓测试；仅显式要求或疑难攻坚规则按风险补 1 条最小行为用例；合流、全量验证与实机验收由主控统一完成；两轮受阻后暂停汇报。',
    en: 'Route by task nature with minimal edits and no unsolicited refactors; implementation workers run only the specified local check (or verify="none") and must not add unsolicited defensive unit tests or run full repo suites; add 1 minimal behavior test only when explicitly requested or on hard-fix roles; the host owns integration, full suites, and live checks; pause after 2 blocked rounds.',
  },
  risk_tested: {
    zh: '按任务性质路由并保持最小改动，不擅自重构或增加抽象层；纯 UI/配置/文档免单测（以类型检查/构建收口），非显而易见 Bug 或核心状态/并发改动补 1 条最小行为用例，禁止过度 mock、测内部细节或弱化断言；子代理仅跑局部检查，合流与全量快测由主控完成；两轮受阻后暂停汇报。',
    en: 'Route by task nature with minimal edits; skip unit tests for pure UI/config/docs and add 1 minimal behavior test for non-obvious bugs or core state/concurrency changes without over-mocking or relaxing assertions; workers run local checks only while host runs full suites after merge; pause after 2 blocked rounds.',
  },
};

export function resolveHostVerificationRule(policy: VerificationPolicy, lang: PromptLang = 'zh'): string {
  if (policy === 'off') return '';
  return HOST_VERIFICATION_RULES[policy === 'risk_tested' ? 'risk_tested' : 'minimal'][lang];
}

export function resolveWorkerVerifyDirective(opts: {
  explicitVerify?: string;
  ruleVerifyMode?: RuleVerifyMode;
  verificationPolicy: VerificationPolicy;
  sandbox: SandboxMode;
}): string {
  const trimmed = opts.explicitVerify?.trim() || '';
  if (trimmed) {
    if (/^(none|off|skip)$/i.test(trimmed)) {
      return 'NONE — do NOT write or run tests; complete the assigned edits and report concisely.';
    }
    return `Run ONLY \`${trimmed}\`; do NOT add unsolicited defensive unit tests, extra test files, or heavy mocks; do NOT run full repo suites.`;
  }
  if (opts.sandbox === 'read-only') return '';

  const effectiveMode: Exclude<RuleVerifyMode, 'inherit'> | '' =
    opts.ruleVerifyMode && opts.ruleVerifyMode !== 'inherit'
      ? opts.ruleVerifyMode
      : opts.verificationPolicy === 'minimal'
        ? 'local_check'
        : opts.verificationPolicy === 'risk_tested'
          ? 'risk_test'
          : '';

  if (effectiveMode === 'none') {
    return 'NONE — do NOT write or run unit tests; complete the assigned edits and report concisely.';
  }
  if (effectiveMode === 'local_check') {
    return 'Run only the assigned local check; do NOT add unsolicited defensive unit tests, extra test files, or heavy mocks; do NOT run full repo test suites (host runs integration tests after merge).';
  }
  if (effectiveMode === 'risk_test') {
    return 'Keep edits minimal; add at most 1 focused behavior test only for non-obvious bug fixes or core state/concurrency logic (skip tests for UI/config/docs, avoid over-mocking); run only the assigned local check, never full repo suites.';
  }
  return '';
}
