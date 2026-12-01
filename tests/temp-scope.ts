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
