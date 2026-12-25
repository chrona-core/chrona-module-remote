import { runMigration, storage } from 'chrona/storage';
import { migrateHosts } from './export-hosts';

await runMigration(1, 2, () => migrateHosts(storage.resource('provider', 'tree')));
