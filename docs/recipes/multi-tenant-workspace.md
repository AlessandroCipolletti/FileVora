# Tenant as workspace

Filevora does not store membership or roles. The host authenticates and passes a principal. Map a product workspace to `tenantId` and the signed-in user to `id`.

```ts
const files = createFiles({
  storage: { driver: 's3', /* ... */ },
  metadata: { mode: 'stored', url: process.env.FILEVORA_DATABASE_URL },
  defaults: { preset: 'media-library' },
});

createFilesHandler({
  files,
  async authenticate(request) {
    const user = await yourAuth(request);
    if (!user) return null;
    return { id: user.id, tenantId: user.workspaceId };
  },
  async authorize() {
    return true;
  },
  async policy() {
    return {};
  },
});
```

Host attributes (`attrs` on create, `PATCH /files/:id/attrs`) hold product fields such as `source`. Favorites are per principal inside the tenant. `libraryHidden` hides an asset from the default list. Workflow, credits, and editing jobs stay in the host.
