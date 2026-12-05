/**
 * MOCK of the dstack guest agent, for tests that must run without the dstack
 * simulator binary. It answers the three RPCs the enclave app uses, with the
 * JSON shapes that `@phala/dstack-sdk` 0.5.8 sends and reads and that the
 * official simulator (v0.5.3) was observed to return:
 *
 *   POST /GetQuote {"report_data": hex}        -> {"quote": hex, "event_log": json string, "report_data": hex}
 *   POST /GetKey   {"path","purpose","algorithm"} -> {"key": hex, "signature_chain": [hex]}
 *   POST /Info     {}                           -> {"app_id", "instance_id", "tcb_info": json string, ...}
 *
 * The quote has the layout of a TDX v4 quote and registers that are
 * consistent with the event log, but no signature: nothing can verify it.
 */
import { createHash, createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";

const sha384 = (...parts: Uint8Array[]): Buffer => {
  const h = createHash("sha384");
  for (const p of parts) h.update(p);
  return h.digest();
};

const DSTACK_RUNTIME_EVENT = 0x08000001;

function appEvent(event: string, payload: Buffer): Record<string, unknown> {
  const type = Buffer.alloc(4);
  type.writeUInt32LE(DSTACK_RUNTIME_EVENT);
  return {
    imr: 3,
    event_type: DSTACK_RUNTIME_EVENT,
    digest: sha384(type, Buffer.from(":"), Buffer.from(event), Buffer.from(":"), payload).toString("hex"),
    event,
    event_payload: payload.toString("hex"),
  };
}

export interface MockDstack {
  server: Server;
  endpoint: string;
  /** Hex, 32 bytes. */
  composeHash: string;
  close(): Promise<void>;
}

export async function startMockDstack(port: number, options: { composeHash?: string } = {}): Promise<MockDstack> {
  const composeHash = options.composeHash ?? createHash("sha256").update("mock app-compose.json").digest("hex");
  const appId = composeHash.slice(0, 40);
  const events: Record<string, unknown>[] = [
    // Boot-time measurements of firmware, kernel and rootfs, reduced to one opaque event each.
    ...[0, 1, 2].map((imr) => ({
      imr,
      event_type: 1,
      digest: sha384(Buffer.from(`mock boot event for rtmr${imr}`)).toString("hex"),
      event: "",
      event_payload: "",
    })),
    appEvent("system-preparing", Buffer.alloc(0)),
    appEvent("app-id", Buffer.from(appId, "hex")),
    appEvent("compose-hash", Buffer.from(composeHash, "hex")),
    appEvent("instance-id", createHash("sha1").update("mock instance").digest()),
    appEvent("boot-mr-done", Buffer.alloc(0)),
    appEvent("key-provider", Buffer.from(JSON.stringify({ name: "mock", id: "" }))),
    appEvent("system-ready", Buffer.alloc(0)),
  ];
  const rtmrs = [0, 1, 2, 3].map((imr) => {
    let mr: Buffer = Buffer.alloc(48);
    for (const e of events.filter((x) => x.imr === imr)) mr = sha384(mr, Buffer.from(e.digest as string, "hex"));
    return mr;
  });
  const mrtd = sha384(Buffer.from("mock mrtd"));

  const quoteFor = (reportData: Buffer): Buffer => {
    const header = Buffer.alloc(48);
    header.writeUInt16LE(4, 0); // version
    header.writeUInt16LE(2, 2); // ECDSA-P256 attestation key
    header.writeUInt32LE(0x81, 4); // TDX
    const body = Buffer.alloc(584);
    mrtd.copy(body, 136);
    rtmrs.forEach((mr, i) => mr.copy(body, 328 + 48 * i));
    reportData.copy(body, 520);
    return Buffer.concat([header, body, Buffer.alloc(4)]); // zero-length signature section
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const reply = (body: unknown): void => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      } catch {
        return reply({ error: "invalid JSON" });
      }
      const method = (req.url ?? "").replace(/^\/(prpc\/)?/, "").split("?")[0];
      if (method === "GetQuote") {
        const given = Buffer.from(String(args.report_data ?? ""), "hex");
        if (given.length > 64) return reply({ error: "report_data too large" });
        const reportData = Buffer.alloc(64);
        given.copy(reportData);
        return reply({
          quote: quoteFor(reportData).toString("hex"),
          event_log: JSON.stringify(events),
          report_data: reportData.toString("hex"),
        });
      }
      if (method === "GetKey") {
        const key = createHmac("sha256", "mock dstack app key").update(`${String(args.path ?? "")}|${String(args.purpose ?? "")}`).digest();
        return reply({ key: key.toString("hex"), signature_chain: [] });
      }
      if (method === "Info") {
        const hex = (b: Buffer): string => b.toString("hex");
        const tcb = {
          mrtd: hex(mrtd),
          rtmr0: hex(rtmrs[0] as Buffer),
          rtmr1: hex(rtmrs[1] as Buffer),
          rtmr2: hex(rtmrs[2] as Buffer),
          rtmr3: hex(rtmrs[3] as Buffer),
          compose_hash: composeHash,
          event_log: events,
          app_compose: "{}",
        };
        return reply({ app_id: appId, instance_id: "", app_name: "mock", compose_hash: composeHash, tcb_info: JSON.stringify(tcb) });
      }
      return reply({ error: `Service not found: ${method}` });
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    server,
    endpoint: `http://127.0.0.1:${port}`,
    composeHash,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
