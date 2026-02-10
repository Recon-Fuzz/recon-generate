import Database from "better-sqlite3";
import { SCHEMA_SQL } from "./schema";

export function openDatabase(dbPath: string): Database.Database {
    const db = new Database(dbPath);

    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("synchronous = NORMAL");

    return db;
}

export function initializeSchema(db: Database.Database): void {
    db.exec(SCHEMA_SQL);
}

export function createDatabase(dbPath: string): Database.Database {
    const db = openDatabase(dbPath);
    initializeSchema(db);
    return db;
}
