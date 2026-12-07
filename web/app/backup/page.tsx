import { BackupPage } from '../../src/features/backup/backup-page.tsx';

// Backup and restore (DES-0005, Behaviour 3): a page of its own, reached from the library's sidebar.
export default function BackupRoute() {
  return <BackupPage />;
}
