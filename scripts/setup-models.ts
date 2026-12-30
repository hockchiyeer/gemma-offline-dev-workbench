import os from 'node:os';
import { createSetupManager, isAllowedModelTag, recommendModelSet } from '../server/ollamaSetup.ts';

/**
 * npm run setup:models [-- --model gemma4:e2b] [-- --check]
 * Installs Ollama if missing (Windows), starts it, and downloads Gemma, Qwen, Mistral and DeepSeek
 * models (or only --model). --soft never fails the caller (used by `npm run dev`).
 */
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const manager = createSetupManager();
const system = await manager.getSystemInfo();
const pathNote = !system.ollamaInstalled
  ? 'n/a'
  : system.ollamaOnPath
    ? 'on PATH'
    : 'not on PATH yet';
console.log(
  `System: ${system.platform}, ${system.totalMemGiB} GiB RAM · Ollama ${system.ollamaInstalled ? 'installed' : 'NOT installed'} (${pathNote})` +
    ` · service ${system.ollamaRunning ? 'running' : 'stopped'} · models: ${system.installedModels.join(', ') || 'none'}`
);

if (args.includes('--check')) process.exit(system.ollamaRunning && system.installedModels.length ? 0 : 1);

const soft = args.includes('--soft');
const model = flag('--model');
const targets = model ? [model] : recommendModelSet(os.totalmem());
const invalid = targets.filter((t) => !isAllowedModelTag(t));
if (invalid.length) {
  console.error(`Not a supported local model tag: ${invalid.join(', ')} (expected e.g. gemma4:e4b or qwen3.5:4b).`);
  process.exit(soft ? 0 : 2);
}
console.log(`Target models: ${targets.join(', ')}`);

let last = '';
const timer = setInterval(() => {
  const s = manager.getState();
  const line = `[${s.phase}] ${s.message}${s.percent !== null ? ` ${s.percent}%` : ''}`;
  if (line !== last) {
    process.stdout.write(`${line}\n`);
    last = line;
  }
}, 1000);
process.on('SIGINT', () => manager.cancel());

const final = await manager.runToCompletion(model);
clearInterval(timer);
if (final.phase === 'done') {
  for (const entry of final.log) {
    if (entry.includes('PATH') || entry.includes('profile')) {
      console.log(`ℹ ${entry}`);
    }
  }
  console.log(`\n✔ ${final.message}\nStart the app with: npm run build && npm start`);
} else {
  console.error(`\n✖ ${final.error ?? final.message}`);
  if (final.manualHint) console.error(final.manualHint);
  process.exit(soft ? 0 : 1);
}
