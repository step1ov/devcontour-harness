import { posix } from 'node:path';

/**
 * Gates, которые сверяют дерево с последним коммитом или требуют чистого
 * закоммиченного дерева (alpha.84): `git diff --exit-code HEAD`, `git diff
 * --quiet` без ревизии (дерево против индекса, а индекс исполнителя — HEAD),
 * `git diff-index --quiet HEAD`, `git status --porcelain`. Исполнитель не
 * коммитит, поэтому в его дереве такой gate не проходит никогда, а вопрос о нём
 * ведущему или владельцу — пустая трата хода. Это проверки controller: они
 * исполняются как есть после коммита controller (сдача, кандидат, выпуск), а
 * самопроверка исполнителя их не повторяет дословно.
 *
 * Разбор статический и осторожный: текст команды (и скрипта `sh -c`) делится
 * на простые команды по `&&`, `||`, `;`, `|`, переводу строки и подстановкам
 * `$(…)`/`` `…` ``; узнаётся только явный вызов `git` с этими подкомандами и
 * флагами. Скрипты package.json не раскрываются: такой gate остаётся обычным.
 */
export interface ControllerCheck {
  /** `head-diff` — сверка с коммитом; `clean-tree` — дерево без изменений. */
  kind: 'head-diff' | 'clean-tree';
  /** Найденная команда git, для человека. */
  command: string;
}

/** Ревизия «не диапазон»: `HEAD`, `HEAD~1`, `@`, `main`, sha. */
const singleRev = (arg: string) => !arg.includes('..') && /^[\w@^~./{}-]+$/.test(arg);

/** Глобальные флаги git со значением отдельным аргументом. */
const gitValueFlags = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/** Простые команды текста: аргументы без кавычек. */
function simpleCommands(text: string): string[][] {
  return text
    .split(/&&|\|\||[;|\n`]|\$\(|[()]/)
    .map((s) =>
      s
        .trim()
        .split(/\s+/)
        .map((t) => t.replace(/^['"]+|['"]+$/g, ''))
        .filter(Boolean),
    )
    .filter((argv) => argv.length > 0);
}

/** Проверка controller в одной простой команде, или undefined. */
function inCommand(argv: readonly string[]): ControllerCheck | undefined {
  let i = 0;
  // Присваивания и обёртки перед git: `CI=1 git …`, `! git …`, `env git …`.
  while (
    i < argv.length &&
    (/^\w+=/.test(argv[i]!) || ['!', 'env', 'command', 'exec'].includes(argv[i]!))
  )
    i++;
  if (posix.basename(argv[i] ?? '') !== 'git') return undefined;
  const text = argv.slice(i).join(' ');
  i++;
  while (i < argv.length && argv[i]!.startsWith('-')) {
    if (gitValueFlags.has(argv[i]!)) i++;
    i++;
  }
  const sub = argv[i];
  const args = argv.slice(i + 1);
  const dash = args.indexOf('--');
  const before = dash === -1 ? args : args.slice(0, dash);
  const flags = before.filter((a) => a.startsWith('-'));
  const revs = before.filter((a) => !a.startsWith('-'));
  const exits = flags.some((f) => f === '--exit-code' || f === '--quiet');
  const cached = flags.some((f) => f === '--cached' || f === '--staged');
  if (sub === 'diff') {
    if (!exits || cached || flags.includes('--no-index')) return undefined;
    // Без ревизии — дерево против индекса; одна ревизия — дерево против неё.
    if (revs.length === 0 || (revs.length === 1 && singleRev(revs[0]!)))
      return { kind: 'head-diff', command: text };
    return undefined;
  }
  if (sub === 'diff-index')
    return exits && !cached && revs.length === 1 ? { kind: 'head-diff', command: text } : undefined;
  if (sub === 'diff-files') return exits ? { kind: 'head-diff', command: text } : undefined;
  if (sub === 'status')
    return flags.some((f) => f.startsWith('--porcelain') || f === '--short' || f === '-s')
      ? { kind: 'clean-tree', command: text }
      : undefined;
  return undefined;
}

/** Проверка controller в команде gate (argv), или undefined. */
export function controllerCheckOf(command: readonly string[]): ControllerCheck | undefined {
  for (const argv of simpleCommands(command.join(' '))) {
    const found = inCommand(argv);
    if (found) return found;
  }
  return undefined;
}

/** Gates, которые самопроверка исполнителя не повторяет дословно. */
export function controllerChecks<G extends { id: string; command: readonly string[] }>(
  gates: readonly G[],
): { gate: G; check: ControllerCheck }[] {
  return gates.flatMap((gate) => {
    const check = controllerCheckOf(gate.command);
    return check ? [{ gate, check }] : [];
  });
}

/**
 * Текст исполнителю (заказ writer): какие gates его самопроверка не исполняет
 * дословно, чем их заменить и что их исполнит controller после коммита.
 */
export function controllerChecksWriterText(
  gates: readonly { id: string; command: readonly string[] }[],
): string | undefined {
  const found = controllerChecks(gates);
  if (!found.length) return undefined;
  const named = found.map((f) => `${f.gate.id} (${f.check.command.slice(0, 300)})`).join('; ');
  return (
    `Controller checks (runs after the controller commit): ${named}. ` +
    'They compare the tree with the last commit or need a clean committed tree, and you must not commit, so they cannot pass in your worktree: at self-check do not run them as written, do not report them as failing and do not ask about them. ' +
    'Instead check what they protect against the working tree: for a diff check, save the output of the same git diff without --exit-code/--quiet, run the gates it depends on (generators), and compare again — no new difference beyond your own edits is a pass; for a clean-tree check, make sure the gates you ran left no files outside your change. ' +
    'The harness runs these gates as written after it commits your change (at handover, or in the full gates run of the release review when the flow has no handover gates); a failure there comes back to you.'
  );
}
