import type { CodecMode } from "./remote/vaultMeta";
import type { SyncRules } from "./vault/rules";

export interface PdsSyncSettings {
  oauthDid: string;
  identifier: string;
  installId: string;
  vaultSpace: string;
  vaultCodec: CodecMode | "";
  vaultName: string;

  publishing: boolean;
  publicationUri: string;
  publicationName: string;
  publicationUrl: string;
  publicationRepairPrompted: boolean;
  publicationLeaflet: boolean;
  publicationFormat: PublicationFormat;

  syncRules: SyncRules;
  rescanPending: boolean;
  autoSync: boolean;
  syncIntervalMinutes: number;
}

export type PublicationFormat = "auto" | "markpub" | "leaflet";

export const PUBLICATION_COLLECTION = "site.standard.publication";
export const DOCUMENT_COLLECTION = "site.standard.document";
export const LEGACY_NOTE_COLLECTION = "xyz.2877686.obsidian-pds-sync.note";

export const DEFAULT_SETTINGS: PdsSyncSettings = {
  oauthDid: "",
  identifier: "",
  installId: "",
  vaultSpace: "",
  vaultCodec: "",
  vaultName: "",
  publishing: false,
  publicationUri: "",
  publicationName: "",
  publicationUrl: "",
  publicationRepairPrompted: false,
  publicationLeaflet: false,
  publicationFormat: "auto",
  syncRules: { mode: "vault", folders: [], excludes: [] },
  rescanPending: false,
  autoSync: true,
  syncIntervalMinutes: 5,
};
