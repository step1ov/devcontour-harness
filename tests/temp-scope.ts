// The first import of every test file (tests/test-temp.test.ts checks it): the
// process writes its temporary files into its own directory, removed on exit.
// See scripts/test-temp.mjs; HARNESS_KEEP_TEST_TMP=1 keeps it.
import { scopeTestTemp } from '../scripts/test-temp.mjs';

scopeTestTemp();

// Паузы перед повтором после недоступного провайдера (alpha.81, по умолчанию
// 1, 3, 10 мин) в тестах выключены: сетевые отказы fixture CLI повторяются
// сразу. Тест паузы задаёт её явно (`HarnessOptions.providerBackoffMs`) или
// переменной своего процесса.
process.env.HARNESS_PROVIDER_BACKOFF_MS ??= '0';

// Уборка корней controller в системном `/tmp` (alpha.83) в тестах выключена:
// процессы тестов не трогают каталоги вне своего TMPDIR. Тест уборки задаёт
// каталог явно (`sweepControllerTemp({ base })`). Значение задаётся всегда, а не
// только при отсутствии: внешнее `HARNESS_TEMP_SWEEP=on` не включает уборку в тестах.
process.env.HARNESS_TEMP_SWEEP = 'off';

// Уборка стеков docker состояния (alpha.85) в тестах выключена так же: тест
// уборки передаёт docker явно (`teardownStacks({ docker })`).
process.env.HARNESS_STACK_TEARDOWN = 'off';
