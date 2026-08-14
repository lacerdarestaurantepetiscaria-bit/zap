/**
 * Forces the test profile before any module reads the environment.
 * `env` is parsed once at boot (by design), so anything a test needs to observe
 * must be set here rather than mutated mid-run.
 */
export default function setup() {
  process.env.NODE_ENV = 'test';
  process.env.ENV_FILE = 'tests/.env.test';
  process.env.DATABASE_URL = '';
  process.env.AI_PROVIDER = 'demo';
  process.env.SEED_DEMO = 'false';
  process.env.LOG_LEVEL = 'silent';
  process.env.SESSION_SECRET = 'test-secret-that-is-at-least-32-characters-long';
  process.env.WHATSAPP_VERIFY_TOKEN = 'verify-token-de-teste';
  process.env.ODIN_API_TOKEN = 'token-integracao-teste';
}
