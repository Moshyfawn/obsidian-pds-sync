import type { AtpClient } from "../atproto/client";
import { DOCUMENT_COLLECTION, PUBLICATION_COLLECTION } from "../settings";
import { tid } from "../util/tid";
import { isLeafletPublication, listAll, type PublicationOption } from "./atproto";

const SELF = "self";

const publicationUri = (did: string, rkey: string) =>
  `at://${did}/${PUBLICATION_COLLECTION}/${rkey}`;

export function needsRepair(uri: string, did: string | null): boolean {
  return did !== null && uri === publicationUri(did, SELF);
}

export function wellKnownUrl(publicationUrl: string): string | null {
  try {
    const url = new URL(publicationUrl);
    return `${url.origin}/.well-known/${PUBLICATION_COLLECTION}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export async function repairPublication(
  client: AtpClient,
  uri: string,
): Promise<PublicationOption> {
  const { did } = client;
  if (!did || !needsRepair(uri, did)) throw new Error("this publication doesn't need repair");
  const publications = await listAll(client, PUBLICATION_COLLECTION);
  const old = publications.find((p) => p.rkey === SELF);
  if (!old) throw new Error("this publication is no longer in your account");
  const value = JSON.stringify(old.value);
  const copy = publications.find((p) => p.rkey !== SELF && JSON.stringify(p.value) === value);
  const rkey = copy?.rkey ?? tid();
  if (!copy)
    await client.putRecord({ collection: PUBLICATION_COLLECTION, rkey, record: old.value });
  const target = publicationUri(did, rkey);
  for (const doc of await listAll(client, DOCUMENT_COLLECTION)) {
    if (doc.value.site !== uri) continue;
    await client.putRecord({
      collection: DOCUMENT_COLLECTION,
      rkey: doc.rkey,
      record: { ...doc.value, site: target },
    });
  }
  await client.deleteRecord({ collection: PUBLICATION_COLLECTION, rkey: SELF });
  const url = typeof old.value.url === "string" ? old.value.url : "";
  const name = typeof old.value.name === "string" && old.value.name ? old.value.name : url;
  return { uri: target, url, name, leaflet: isLeafletPublication(old.value) };
}
