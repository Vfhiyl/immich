import {
  Column,
  CreateDateColumn,
  ForeignKeyColumn,
  Index,
  PrimaryGeneratedColumn,
  Table,
  type Generated,
  type Timestamp,
} from '@immich/sql-tools';
import { UserTable } from 'src/schema/tables/user.table.js';

/**
The logs that users sent from the mobile app, for administrators: each is a file on the server's disk (in the media
location, never on a storage backend), of which this keeps where it is and what it is from
*/
@Table({ name: 'app_log' })
@Index({ columns: ['createdAt'] })
export class AppLogTable {
  @PrimaryGeneratedColumn()
  id!: Generated<string>;

  @CreateDateColumn()
  createdAt!: Generated<Timestamp>;

  @ForeignKeyColumn(() => UserTable, { onUpdate: 'CASCADE', onDelete: 'CASCADE' })
  userId!: string;

  /** manual (the user sent it) or crash (sent by itself after the app crashed) */
  @Column({ type: 'character varying' })
  reason!: string;

  @Column({ type: 'character varying', nullable: true })
  device!: string | null;

  @Column({ type: 'character varying', nullable: true })
  appVersion!: string | null;

  /** Bytes of the file */
  @Column({ type: 'bigint' })
  size!: number;

  /** Where the file is on the server's disk */
  @Column({ type: 'text' })
  path!: string;
}
