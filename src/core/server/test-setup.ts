import { log } from './src/log';

// Code under test logs through the shared logger; a test that asserts on
// lines gives it a capturing sink of its own.
log.setSinks([]);
