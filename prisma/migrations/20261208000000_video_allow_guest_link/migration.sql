-- Per-version switch for share-page guest (view-only) links. Defaults on.
ALTER TABLE "Video" ADD COLUMN "allowGuestLink" BOOLEAN NOT NULL DEFAULT true;
