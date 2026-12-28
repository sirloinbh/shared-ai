// Managed file. Generated from registry/projects.json in sirloinbh/project-standards. Do not edit here; change the registry.
// Every active app and the port of its API container.
export const REGISTRY_APPS: readonly (readonly [string, number])[] = [
  ['workout-memo', 3101],
  ['study-log', 3102],
  ['health-log', 3103],
  ['life-journal', 3104],
  ['money-ledger', 3105],
  ['cert-manager', 3106],
  ['plan-routine', 3107],
  ['dev-career-portfolio', 3108],
  ['mock-trading', 3113],
  ['news-digest', 3114],
  ['home', 3115],
  ['job-hunt', 3116],
];

// Who may use each app: shared-ai offers a user who is not the owner no tool of an owner-only app (sirloinbh/shared-ai#107).
export const APP_MODES: Readonly<Record<string, 'open' | 'owner-only'>> = {
  'workout-memo': 'owner-only',
  'study-log': 'open',
  'health-log': 'owner-only',
  'life-journal': 'open',
  'money-ledger': 'open',
  'cert-manager': 'open',
  'plan-routine': 'open',
  'dev-career-portfolio': 'open',
  'mock-trading': 'open',
  'news-digest': 'open',
  'home': 'open',
  'job-hunt': 'open',
};
