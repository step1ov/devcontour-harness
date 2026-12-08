// Классы дефектов ревью выпуска (alpha.88, P22c-2): одно определение для
// запроса ревью и для запросов агента. Прежде список был только у ревью:
// агент писал откат к хосту по умолчанию в тесте, ревью ловило его через
// раунд — лишний раунд исправлений.
import { SAFE_DEFAULT_TEXT } from './safe-default.ts';

/** Классы, которые ищет каждый раунд ревью выпуска (alpha.84). */
export const RELEASE_DEFECT_CLASS_LIST =
  'tests weakened so that they pass without proving the behaviour — skipped, made conditional, or silently passing when the environment, a service or a setting is missing (a missing test environment must fail the run, not skip it); environment or config lookups that fall back to standard ports, default hosts or default services instead of failing when the setting is missing (the safe default defined below is not this class); untrusted input accepted without decoding or validating its content (for example an upload accepted by its container type or extension without a decodable image, a payload stored without validation)';

/** Известные классы второго первого прохода ревью выпуска (alpha.83). */
export const KNOWN_DEFECT_CLASS_LIST =
  'web APIs available only in a secure context (for example crypto.randomUUID, navigator.clipboard, service workers) used on a page that can be served over plain HTTP (a LAN address, a local install); singleton rows and unique constraints that a second create, a concurrent request, a re-run of setup or a migration conflicts with; reachability or online checks (internet access, an external host) that block use on a LAN or offline although the brief allows it; expiry and cleanup jobs that race with a session, token or record still in use';

/**
 * Те же классы для агента (первый запрос и каждое сообщение исправлений):
 * искать их в своём diff до сдачи хода.
 */
export const AGENT_DEFECT_CLASSES_TEXT =
  'Defect classes the release review blocks on, in all the code this release adds or changes: ' +
  RELEASE_DEFECT_CLASS_LIST +
  '; ' +
  KNOWN_DEFECT_CLASS_LIST +
  '. Before you end your turn, search your diff (base..HEAD) for each of these classes and fix every instance, in tests too. The review also blocks on a setting (environment variable, config key, flag) that this release adds but does not update in every place it lives that the release may change (environment example, config schema and validation, docs, tests). ' +
  SAFE_DEFAULT_TEXT;
