import { supervise } from './launcher';

await supervise(import.meta.dir, process.argv.slice(2));
