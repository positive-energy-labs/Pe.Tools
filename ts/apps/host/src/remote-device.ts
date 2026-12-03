import { readCredential, releaseCredential } from "@pe/host-contracts/credential-read";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import { deviceSessionSchema, type DeviceTransport, type Pairing } from "@pe/host-contracts/pe-api";
import {
  read as readFile,
  stateValue,
  updateState,
  stateKind,
  type StoredFile,
} from "@pe/host-contracts/kinds";
import { Refused } from "@pe/host-internal/refused";
import { hostOwnership } from "./host-ownership.ts";

const persistedSchema = z.strictObject({
  environmentId: z.uuid(),
  sessions: z.array(deviceSessionSchema.strict().extend({ digest: z.string() })),
});
const emptyDevices = (): z.infer<typeof persistedSchema> => ({
  environmentId: randomUUID(),
  sessions: [],
});
export const devicesKind = stateKind({
  schema: persistedSchema,
  place: (_service: string) => "Paired devices",
  segments: (service: string) => [service, "devices.json"],
});
const digest = (token: string) => createHash("sha256").update(token).digest("hex");
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const DEVICE_COOKIE = `pe-device-${hostOwnership.serviceName}`;
const denied = (code: "device.unpaired" | "device.revoked" | "device.pairing", reason: string) =>
  new Refused({
    code,
    door: "device",
    reason,
    remedy: "Ask a human at the host to pair this device in Sharing settings.",
  });

/** One host identity and one credential per device, independent of the connection address. */
export function createDevices(
  file?: StoredFile<z.infer<typeof persistedSchema>, "state">,
  now = () => Date.now(),
) {
  type State = z.infer<typeof persistedSchema>;
  const defaults = emptyDevices();
  let memory = defaults;
  const current = (): State => (file ? (stateValue(readFile(file)) ?? defaults) : memory);
  let pending: (Pairing & { digest: string; attempts: number }) | undefined;
  const save = (change: (state: State) => State) =>
    file
      ? updateState(file, (stored) => change(stored ?? defaults), JSON.stringify)
      : (memory = change(memory));
  const active = (id: string) => {
    const session = current().sessions.find((row) => row.id === id);
    if (!session)
      throw denied("device.unpaired", "This device is not paired with this environment.");
    if (session.revokedAt || Date.parse(session.expiresAt) <= now())
      throw denied("device.revoked", "This device session was revoked or expired.");
    return session;
  };
  const pendingSlot = `pairing:${defaults.environmentId}`;
  let pairingExpiry: ReturnType<typeof setTimeout> | undefined;
  const endPairing = () => {
    pending = undefined;
    clearTimeout(pairingExpiry);
    releaseCredential(pendingSlot);
  };
  const deviceExpiries = new Map<string, ReturnType<typeof setTimeout>>();
  const endDevice = (id: string) => {
    clearTimeout(deviceExpiries.get(id));
    deviceExpiries.delete(id);
    releaseCredential(`device:${id}`);
  };
  const expireDevice = (id: string, expiry: number) => {
    const delay = expiry - now();
    if (delay <= 0) return endDevice(id);
    deviceExpiries.set(
      id,
      setTimeout(() => expireDevice(id, expiry), Math.min(delay, 2 ** 31 - 1)).unref(),
    );
  };
  const publicSession = ({ digest: _secret, ...session }: State["sessions"][number]) => session;
  return {
    active,
    list: () => {
      const { environmentId, sessions } = current();
      return { environmentId, sessions: sessions.map(publicSession) };
    },
    pair(audience: "browser" | "mcp"): Pairing {
      const code = Array.from(
        { length: 8 },
        () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)],
      ).join("");
      const pairing = {
        environmentId: current().environmentId,
        code,
        audience,
        expiresAt: new Date(now() + 2 * 60_000).toISOString(),
      };
      endPairing();
      readCredential(pendingSlot, () => code);
      pairingExpiry = setTimeout(endPairing, 2 * 60_000).unref();
      pending = { ...pairing, code: "", digest: digest(code), attempts: 0 };
      return pairing;
    },
    claim(code: string, label: string, transport: DeviceTransport, login?: string) {
      if (!pending || Date.parse(pending.expiresAt) <= now())
        throw denied("device.pairing", "Pairing code is invalid, used, replaced, or expired.");
      // One budget across all addresses and transports. Only a host human can replace it.
      if (pending.attempts >= 5)
        throw denied("device.pairing", "Too many attempts. Ask the host for a new pairing code.");
      if (pending.digest !== digest(code.trim().toUpperCase().replace(/[\s-]/g, ""))) {
        pending.attempts++;
        if (pending.attempts >= 5) releaseCredential(pendingSlot);
        throw denied(
          "device.pairing",
          pending.attempts >= 5
            ? "Too many attempts. Ask the host for a new pairing code."
            : "Pairing code is incorrect.",
        );
      }
      const raw = randomBytes(32).toString("base64url");
      const session = deviceSessionSchema.parse({
        id: randomUUID(),
        label,
        audience: pending.audience,
        createdAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + 30 * 24 * 60 * 60_000).toISOString(),
        revokedAt: null,
        lastSeenAt: null,
        transports: [transport],
        login,
      });
      const saved = save((state) => {
        if (pending?.environmentId !== state.environmentId)
          throw denied("device.pairing", "The host changed. Ask for a new pairing code.");
        return {
          ...state,
          sessions: [...state.sessions, { ...session, digest: digest(raw) }],
        };
      });
      endPairing();
      const slot = `device:${session.id}`;
      const token = readCredential(slot, () => raw);
      expireDevice(session.id, Date.parse(session.expiresAt));
      return { environmentId: saved.environmentId, session, token };
    },
    authenticate(token: string, transport: DeviceTransport, login?: string) {
      const found = current().sessions.find((row) => row.digest === digest(token));
      if (!found)
        throw denied("device.unpaired", "The device credential is unknown to this environment.");
      const session = active(found.id);
      if (login && session.login && login !== session.login)
        throw denied("device.unpaired", "This device credential belongs to another tailnet login.");
      const updated = {
        ...session,
        lastSeenAt: new Date(now()).toISOString(),
        transports: [...new Set([...session.transports, transport])],
      };
      // Persist transport changes, throttle last-seen writes to once per minute.
      if (
        !session.transports.includes(transport) ||
        !session.lastSeenAt ||
        now() - Date.parse(session.lastSeenAt) >= 60_000
      )
        save((state) => ({
          ...state,
          sessions: state.sessions.map((row) => (row.id === session.id ? updated : row)),
        }));
      return publicSession(updated);
    },
    revoke(id: string) {
      const session = current().sessions.find((row) => row.id === id);
      if (!session) throw denied("device.unpaired", "Unknown device session.");
      save((state) => ({
        ...state,
        sessions: state.sessions.map((row) =>
          row.id === id ? { ...row, revokedAt: new Date(now()).toISOString() } : row,
        ),
      }));
      endDevice(id);
    },
  };
}
export type Devices = ReturnType<typeof createDevices>;

export function deviceCredential(headers: Readonly<Record<string, string | undefined>>) {
  const bearer = headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
  const cookie = headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${DEVICE_COOKIE}=`))
    ?.slice(DEVICE_COOKIE.length + 1);
  return bearer
    ? { token: bearer, audience: "mcp" as const }
    : cookie
      ? { token: cookie, audience: "browser" as const }
      : undefined;
}
