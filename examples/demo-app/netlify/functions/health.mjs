import { health } from '../../src/health.mjs';

export default async () => Response.json(health());

export const config = { path: '/api/health' };
