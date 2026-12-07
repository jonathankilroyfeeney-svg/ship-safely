// Starter load test written by ship-safely, run by k6 in the stress check and after each staging
// deploy. The workflows set the variables below from ship-safely.json (stress.*), so change the
// limits there. It refuses to run against the production URL.
// Run it yourself: k6 run -e BASE_URL=https://staging.example.com tests/load/smoke.js
import http from 'k6/http';
import { check, sleep } from 'k6';

const baseUrl = (__ENV.BASE_URL || '').replace(/\/+$/, '');
const healthPath = (__ENV.HEALTH_PATH || '/').replace(/^\/+/, '');
const productionUrl = (__ENV.PRODUCTION_URL || '').replace(/\/+$/, '');

export const options = {
  vus: Number(__ENV.STRESS_VUS || 10),
  duration: __ENV.STRESS_DURATION || '1m',
  thresholds: {
    http_req_duration: [`p(95)<${Number(__ENV.STRESS_P95_MS || 800)}`],
    http_req_failed: [`rate<${Number(__ENV.STRESS_MAX_ERROR_RATE || 0.01)}`],
  },
};

// The checks run in setup(), not at the top of the file: k6 (and the k6 GitHub Action) first
// reads the file without the variables to validate it, and a top-level error would fail there.
export function setup() {
  if (!baseUrl) throw new Error('Set BASE_URL to the app to load test: staging, or the app started on this machine.');
  if (productionUrl && baseUrl.toLowerCase() === productionUrl.toLowerCase()) {
    throw new Error(`Refusing to stress-test production (${baseUrl}). Use staging, or the app started on this machine.`);
  }
}

export default function () {
  const res = http.get(`${baseUrl}/${healthPath}`);
  check(res, { 'status is below 400': (r) => r.status < 400 });
  sleep(1);
}
