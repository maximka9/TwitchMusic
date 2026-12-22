// Media stays in the browser that selected it. No media bytes or paths go to D1.
export async function media(id: string, file?: File): Promise<Blob> {
  const db = await new Promise<IDBDatabase>((ok, fail) => {
    const req = indexedDB.open("camca-files", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("files");
    req.onerror = () => fail(req.error);
    req.onsuccess = () => ok(req.result);
  });
  return new Promise((ok, fail) => {
    const tx = db.transaction("files", file ? "readwrite" : "readonly");
    const store = tx.objectStore("files");
    const req = file ? store.put(file, id) : store.get(id);
    tx.oncomplete = () => {
      db.close();
      if (file || req.result) ok(file || req.result);
      else fail(Error("Нет файла в этом браузере"));
    };
    tx.onabort = () => {
      db.close();
      fail(tx.error);
    };
  });
}
