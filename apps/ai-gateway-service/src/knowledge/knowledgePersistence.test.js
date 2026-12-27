import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createKnowledgePersistence } from "./knowledgePersistence.js";

describe("knowledge persistence", () => {
  it("degrades to an empty document list for corrupted JSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "knowledge-persistence-"));
    const fileStorePath = join(root, "documents.json");
    await writeFile(fileStorePath, "{broken");

    try {
      const persistence = createKnowledgePersistence({
        storageMode: "file",
        persistenceDir: root,
        fileStorePath,
      });

      expect(persistence.loadDocuments()).toEqual([]);
      expect(persistence.getStatus().file.documentCount).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not overwrite corrupted JSON during a save", async () => {
    const root = await mkdtemp(join(tmpdir(), "knowledge-persistence-"));
    const fileStorePath = join(root, "documents.json");
    const originalContents = "{broken";
    await writeFile(fileStorePath, originalContents);
    const persistence = createKnowledgePersistence({
      storageMode: "file",
      persistenceDir: root,
      fileStorePath,
    });

    try {
      expect(() => persistence.saveDocuments([{
        tenantScopeKey: `knowledge-tenant:v1:${"b".repeat(64)}`,
        sourceId: "source-1",
        documentId: "document-1",
        text: "do not discard existing data",
      }])).toThrow(SyntaxError);
      expect(await readFile(fileStorePath, "utf8")).toBe(originalContents);
      expect(await readdir(root)).toEqual(["documents.json"]);
    } finally {
      persistence.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("atomically replaces the file with complete documents", async () => {
    const root = await mkdtemp(join(tmpdir(), "knowledge-persistence-"));
    const fileStorePath = join(root, "documents.json");
    const tenantScopeKey = `knowledge-tenant:v1:${"a".repeat(64)}`;
    const persistence = createKnowledgePersistence({
      storageMode: "file",
      persistenceDir: root,
      fileStorePath,
    });

    try {
      persistence.saveDocuments([{
        tenantScopeKey,
        sourceId: "source-1",
        documentId: "document-1",
        text: "first document",
        metadata: { revision: 1 },
      }]);
      if (process.platform !== "win32") {
        expect((await stat(fileStorePath)).mode & 0o777).toBe(0o600);
        await chmod(fileStorePath, 0o640);
      }
      persistence.saveDocuments([{
        tenantScopeKey,
        sourceId: "source-1",
        documentId: "document-2",
        text: "replacement document",
        metadata: { revision: 2 },
      }]);
      if (process.platform !== "win32") {
        expect((await stat(fileStorePath)).mode & 0o777).toBe(0o640);
      }

      const stored = JSON.parse(await readFile(fileStorePath, "utf8"));
      expect(stored.version).toBe(2);
      expect(stored.documents).toEqual([{
        tenantScopeKey,
        sourceId: "source-1",
        documentId: "document-2",
        text: "replacement document",
        metadata: { revision: 2 },
      }]);
      expect(persistence.loadDocuments()).toEqual([{
        tenantScopeKey,
        sourceId: "source-1",
        documentId: "document-2",
        title: undefined,
        uri: undefined,
        text: "replacement document",
        sourceTitle: undefined,
        metadata: { revision: 2 },
      }]);
      expect(await readdir(root)).toEqual(["documents.json"]);
    } finally {
      persistence.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
