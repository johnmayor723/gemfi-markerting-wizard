import { createApp } from './app.js';
import { config, assertProduction } from './config.js';

assertProduction();

if (!config.adminKey) console.warn('ADMIN_KEY is not set: workspace creation is disabled');
createApp().listen(config.port, () => console.log(`api on :${config.port}`));
