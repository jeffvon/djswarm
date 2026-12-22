import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_DIR = path.join(HERE, 'template-files');

const TEMPLATE_MAP = {
  '.ai-sync/REPO_MAP.md': 'repo-map.md',
  'AGENTS.md': 'agents.template.md',
  'ARCHITECTURE.md': 'architecture.md',
  'docs/templates/PRD_TEMPLATE.md': 'prd-template.md',
  'docs/templates/TASK_TEMPLATE.json': 'task-template.json',
  'docs/templates/PM_AGENT_PROMPT.md': 'pm-agent-prompt.md',
  '.ai-sync/messages/README.md': 'messages-readme.md',
  '.github/workflows/ai-gate.yml': 'ai-gate.yml',
};

export const TEMPLATE_FILES = Object.fromEntries(
  Object.entries(TEMPLATE_MAP).map(([destination, source]) => [
    destination,
    fs.readFileSync(path.join(TEMPLATE_DIR, source), 'utf8'),
  ]),
);

export { TEMPLATE_MAP, TEMPLATE_DIR };
