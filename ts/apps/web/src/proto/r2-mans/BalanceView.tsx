import { useMemo } from "react";
import { Button, Chip, Input } from "@pe/ui/write";
import { Slider } from "@pe/ui/tactile";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Fan,
  Lock,
  MoveRight,
  Scale,
  Send,
  Unlock,
  Wind,
  X,
} from "lucide-react";
import { fmtNum, fmtSigned, roomBalanceResidual } from "./domain";
import { useR2Mans } from "./store";
import type { RoomRecord } from "./types";

function SankeyRibbons({
  rooms,
  selectedRoomId,
  onSelectRoom,
}: {
  rooms: RoomRecord[];
  selectedRoomId: string | null;
  onSelectRoom: (id: string) => void;
}) {
  const totalSupply = rooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
  const totalReturn = rooms.reduce((s, r) => s + r.terminalReturnCfm, 0);
  const maxVal = Math.max(1, ...rooms.flatMap((r) => [r.terminalSupplyCfm, r.terminalReturnCfm]));
  const count = Math.max(1, rooms.length);
  const W = 860;
  const H = 376;
  const spacing = (H - 96) / count;
  const scale = Math.min(
    0.14,
    (spacing * 0.44) / maxVal,
    110 / Math.max(totalSupply, totalReturn, 1),
  );
  const yOf = (i: number) => 42 + spacing * (i + 0.5);

  return (
    <div className="r2m-sankey-frame">
      <svg
        className="r2m-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="Supply to room residual to return airflow Sankey ribbons in CFM"
      >
        <defs>
          <pattern id="r2m-dots" width="16" height="16" patternUnits="userSpaceOnUse">
            <circle cx="1" cy="1" r="0.75" fill="var(--line)" />
          </pattern>
        </defs>
        <rect width={W} height={H} fill="url(#r2m-dots)" />

        <g className="r2m-svg-kicker" textAnchor="middle">
          <text x="86" y="24">
            SUPPLY →
          </text>
          <text x="430" y="24">
            ROOM · ARITHMETIC RESIDUAL (CLICK TO SELECT)
          </text>
          <text x="774" y="24">
            → RETURN
          </text>
        </g>

        {rooms.map((r, i) => {
          const prevSup = rooms.slice(0, i).reduce((s, x) => s + x.terminalSupplyCfm, 0);
          const prevRet = rooms.slice(0, i).reduce((s, x) => s + x.terminalReturnCfm, 0);
          const startY = H / 2 + scale * (prevSup + r.terminalSupplyCfm / 2 - totalSupply / 2);
          const endY = H / 2 + scale * (prevRet + r.terminalReturnCfm / 2 - totalReturn / 2);
          const cy = yOf(i);
          const isSel = r.id === selectedRoomId;
          const supW = Math.max(r.terminalSupplyCfm > 0 ? 1.5 : 0, scale * r.terminalSupplyCfm);
          const retW = Math.max(r.terminalReturnCfm > 0 ? 1.5 : 0, scale * r.terminalReturnCfm);

          return (
            <g key={r.id} opacity={isSel ? 1 : 0.48} fill="none">
              {supW > 0 && (
                <path
                  d={`M126 ${startY} C215 ${startY} 215 ${cy} 312 ${cy}`}
                  stroke="var(--viz-1)"
                  strokeWidth={supW}
                />
              )}
              {retW > 0 && (
                <path
                  d={`M548 ${cy} C645 ${cy} 645 ${endY} 734 ${endY}`}
                  stroke="var(--ink-mute)"
                  strokeWidth={retW}
                />
              )}
              <path
                d={`M282 ${cy} h30 M548 ${cy} h30`}
                stroke="var(--ink-2)"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
            </g>
          );
        })}

        {/* Supply & Return Plenum Boxes */}
        {[
          { x: 86, val: totalSupply, label: "SUPPLY" },
          { x: 774, val: totalReturn, label: "RETURN" },
        ].map((box) => (
          <g key={box.label} transform={`translate(${box.x} ${H / 2})`} textAnchor="middle">
            <rect
              x="-42"
              y="-58"
              width="84"
              height="116"
              fill="var(--page)"
              stroke="var(--ink-2)"
              rx="2"
            />
            <Fan x="-15" y="-42" width="30" height="30" stroke="var(--ink)" strokeWidth={1.1} />
            <text y="14" fontSize="15" fontWeight="700" fill="var(--ink)" className="r2m-mono">
              {fmtNum(box.val)}
            </text>
            <text y="30" fontSize="9.5" fill="var(--ink-2)" className="r2m-mono">
              CFM
            </text>
            <text y="45" fontSize="8.5" fill="var(--ink-2)">
              {box.label}
            </text>
          </g>
        ))}

        <text x={W / 2} y={H - 10} textAnchor="middle" fontSize="10" fill="var(--ink-2)">
          Ribbon width ∝ CFM · separate OA, exhaust &amp; transfer included in arithmetic residual
        </text>
      </svg>

      {/* Interactive Room Valves overlaid at exact ribbon centers */}
      {rooms.map((r, i) => {
        const res = roomBalanceResidual(r);
        const isSel = r.id === selectedRoomId;
        const tone = res < -25 ? "alarm" : res !== 0 ? "caution" : "done";
        return (
          <button
            key={r.id}
            type="button"
            className="r2m-valve"
            aria-pressed={isSel}
            data-valve-room={r.id}
            style={{ top: `${(yOf(i) / H) * 100}%` }}
            onClick={() => onSelectRoom(r.id)}
          >
            <div className="r2m-valve-name">
              <span className="r2m-truncate">
                {r.revitNumber} {r.revitName}
              </span>
              {r.lockedForHoldTotal && <Lock size={11} className="r2m-muted" />}
            </div>
            <div className="r2m-valve-nums r2m-mono">
              <span>{r.terminalSupplyCfm}→</span>
              <span data-tone={tone}>{fmtSigned(res)}</span>
              <span>→{r.terminalReturnCfm}</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}

export function BalanceView() {
  const wb = useR2Mans();

  // Systems that have modeled rooms
  const systemsWithRooms = useMemo(() => {
    const tags = Array.from(new Set(wb.fixture.rooms.map((r) => r.revitSystemTag)));
    return tags
      .map((tag) => wb.evalByTag.get(tag))
      .filter((e): e is NonNullable<typeof e> => Boolean(e));
  }, [wb.fixture.rooms, wb.evalByTag]);

  const activeSystem =
    wb.evalByTag.get(wb.balanceSystemTag) ?? systemsWithRooms[0] ?? wb.evaluated[0]!;
  const systemRooms = useMemo(
    () => wb.fixture.rooms.filter((r) => r.revitSystemTag === activeSystem.unit.tag),
    [wb.fixture.rooms, activeSystem.unit.tag],
  );

  const selectedRoom =
    systemRooms.find((r) => r.id === wb.selectedRoomId) ?? systemRooms[0] ?? null;

  const totalSupply = systemRooms.reduce((s, r) => s + r.terminalSupplyCfm, 0);
  const totalReturn = systemRooms.reduce((s, r) => s + r.terminalReturnCfm, 0);
  const totalOaSep = systemRooms.reduce(
    (s, r) => s + (r.oaMode === "separate" ? r.oaSupplyCfm : 0),
    0,
  );
  const totalExhaust = systemRooms.reduce((s, r) => s + r.terminalExhaustCfm, 0);
  const totalTransfer = systemRooms.reduce((s, r) => s + r.transferAirCfm, 0);
  const totalResidual = systemRooms.reduce((s, r) => s + roomBalanceResidual(r), 0);

  const fanCfm = activeSystem.equipmentFanCfm ?? 0;
  const designCfm = activeSystem.rhvacCfm;
  const supplyMinusFan = totalSupply - fanCfm;

  const targetSystems = useMemo(
    () =>
      wb.evaluated.filter(
        (e) =>
          !e.isParent &&
          e.unit.kind !== "plant-boiler" &&
          e.unit.kind !== "unit-heater" &&
          e.unit.kind !== "wine",
      ),
    [wb.evaluated],
  );

  const saunaRoom = wb.fixture.rooms.find((r) => r.revitNumber === "228");
  const saunaProposal = wb.zoningProposals.find((p) => p.roomId === saunaRoom?.id);

  return (
    <div className="r2m-balance-layout" data-view-panel="balance">
      {/* TOP ZONE: Sankey Air-Path Ribbons + Hold-Total & Live Zoning Controls */}
      <div className="r2m-balance-top">
        <section className="r2m-card r2m-sankey-card">
          <div className="r2m-card-head">
            <div className="r2m-row">
              <span className="r2m-kicker">
                <Wind size={13} /> Air Paths
              </span>
              <select
                aria-label="Active air system"
                className="r2m-select r2m-mono"
                value={activeSystem.unit.tag}
                onChange={(e) => wb.setBalanceSystemTag(e.target.value)}
              >
                {systemsWithRooms.map((sys) => (
                  <option key={sys.unit.tag} value={sys.unit.tag}>
                    {sys.unit.tag} — {sys.areaServed}
                  </option>
                ))}
              </select>
              <span className="r2m-muted r2m-mono">{activeSystem.unit.model}</span>
            </div>

            <div className="r2m-row">
              <Chip>ManJ {fmtNum(designCfm)} CFM</Chip>
              <Chip tone={fanCfm !== designCfm ? "caution" : "done"}>Fan {fmtNum(fanCfm)} CFM</Chip>
              <Chip tone={Math.abs(supplyMinusFan) > 15 ? "caution" : "done"}>
                Sup {fmtNum(totalSupply)} ({fmtSigned(supplyMinusFan)})
              </Chip>
            </div>
          </div>

          <div className="r2m-sankey-body">
            {systemRooms.length > 0 ? (
              <SankeyRibbons
                rooms={systemRooms}
                selectedRoomId={selectedRoom?.id ?? null}
                onSelectRoom={wb.setSelectedRoomId}
              />
            ) : (
              <div className="r2m-pad r2m-muted">No rooms modeled on {activeSystem.unit.tag}.</div>
            )}
          </div>

          {/* Bottom System-Delta Switcher Pills */}
          <div className="r2m-delta-strip" data-ground="recess" data-scroll="">
            {systemsWithRooms.map((sys) => {
              const sysSup = wb.fixture.rooms
                .filter((r) => r.revitSystemTag === sys.unit.tag)
                .reduce((s, r) => s + r.terminalSupplyCfm, 0);
              const delta = sysSup - (sys.equipmentFanCfm ?? 0);
              return (
                <button
                  key={sys.unit.tag}
                  type="button"
                  className="r2m-delta-pill r2m-mono"
                  aria-pressed={sys.unit.tag === activeSystem.unit.tag}
                  onClick={() => wb.setBalanceSystemTag(sys.unit.tag)}
                >
                  <span>{sys.unit.tag}</span>
                  <span data-tone={delta === 0 ? "done" : "caution"}>{fmtSigned(delta)}</span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Right Side Control Deck: Hold Total Redistribution + Zoning Proposal */}
        <aside className="r2m-card r2m-balance-controls" data-ground="artifact">
          <div className="r2m-card-head">
            <span className="r2m-kicker">Conserved Redistribution &amp; Zoning</span>
            <Button
              kind={wb.holdTotal ? "commit" : "framed"}
              pressed={wb.holdTotal}
              label={wb.holdTotal ? "Hold total: ON" : "Hold total: OFF"}
              onPress={() => wb.setHoldTotal(!wb.holdTotal)}
            />
          </div>

          <div className="r2m-card-body r2m-scroll" data-scroll="">
            {selectedRoom && (
              <div className="r2m-stack-sm">
                <div className="r2m-row-between">
                  <div>
                    <div className="r2m-kicker">Selected Space</div>
                    <strong className="r2m-room-heading">
                      {selectedRoom.revitNumber} {selectedRoom.revitName}
                    </strong>
                  </div>
                  <Button
                    kind="quiet"
                    icon={
                      selectedRoom.lockedForHoldTotal ? <Lock size={12} /> : <Unlock size={12} />
                    }
                    label={selectedRoom.lockedForHoldTotal ? "Locked" : "Unlocked"}
                    pressed={selectedRoom.lockedForHoldTotal}
                    onPress={() =>
                      wb.updateRoomField(selectedRoom.id, {
                        lockedForHoldTotal: !selectedRoom.lockedForHoldTotal,
                      })
                    }
                  />
                </div>

                <div className="r2m-row-between r2m-mono">
                  <span>Supply: {selectedRoom.terminalSupplyCfm} CFM</span>
                  <span className="r2m-muted">System total: {totalSupply} CFM</span>
                </div>

                <Slider
                  label="Redistribute room supply CFM"
                  min={0}
                  max={Math.max(600, totalSupply)}
                  step={5}
                  value={selectedRoom.terminalSupplyCfm}
                  onValueChange={(v) =>
                    wb.setRoomSupplyConserved(activeSystem.unit.tag, selectedRoom.id, v)
                  }
                />

                {wb.lastUnconservedRemainder !== 0 && (
                  <div className="r2m-banner" data-tone="caution" data-unconserved="true">
                    <AlertTriangle size={14} />
                    <div className="r2m-banner-body">
                      <strong>
                        Unconserved remainder: {fmtSigned(wb.lastUnconservedRemainder)} CFM
                      </strong>
                      <p>
                        Locked or zeroed peers could not absorb the full supply shift. Unlock a peer
                        room or adjust fan CFM.
                      </p>
                    </div>
                  </div>
                )}

                <div className="r2m-role-pills">
                  <span className="r2m-tag-pill">Supply: {selectedRoom.supplySourceTag}</span>
                  <span className="r2m-tag-pill">OA: {selectedRoom.oaSourceTag}</span>
                  <span className="r2m-tag-pill">Return: {selectedRoom.returnPathTag}</span>
                </div>

                {/* Live Zoning Proposal (Sauna 228 FC-20 -> FC-21 or any room) */}
                <div className="r2m-zoning-box">
                  <div className="r2m-row-between">
                    <span className="r2m-kicker">Propose Room Zoning Change</span>
                    {saunaRoom && !saunaProposal && (
                      <Button
                        kind="framed"
                        label="Test Sauna 228: FC-20 → FC-21"
                        onPress={() => wb.proposeRoomRezone(saunaRoom.id, "FC-21")}
                      />
                    )}
                  </div>
                  <div className="r2m-row">
                    <span className="r2m-mono">{selectedRoom.revitSystemTag}</span>
                    <MoveRight size={14} />
                    <select
                      aria-label={`Propose new system for ${selectedRoom.revitName}`}
                      className="r2m-select r2m-mono"
                      value={
                        wb.zoningProposals.find((p) => p.roomId === selectedRoom.id)?.toTag ??
                        selectedRoom.revitSystemTag
                      }
                      onChange={(e) => wb.proposeRoomRezone(selectedRoom.id, e.target.value)}
                    >
                      {targetSystems.map((sys) => (
                        <option key={sys.unit.tag} value={sys.unit.tag}>
                          {sys.unit.tag} — {sys.areaServed}
                        </option>
                      ))}
                    </select>
                  </div>
                  <p className="r2m-muted">
                    Changing supply CFM preserves zoning. Moving a room between systems stages a{" "}
                    <strong>Takeoffs Manual J rerun</strong> — prior coincident peaks remain
                    historical until RHVAC returns.
                  </p>
                </div>
              </div>
            )}

            {/* Staged Zoning Proposals Deck */}
            {wb.zoningProposals.length > 0 && (
              <div className="r2m-stack-sm">
                {wb.zoningProposals.map((prop) => {
                  const fromEv = wb.evalByTag.get(prop.fromTag);
                  const toEv = wb.evalByTag.get(prop.toTag);
                  const fromProvNet = (fromEv?.netLoad ?? 0) - prop.roomNet;
                  const toProvNet = (toEv?.netLoad ?? 0) + prop.roomNet;
                  const fromProvCfm = (fromEv?.rhvacCfm ?? 0) - prop.roomCfm;
                  const toProvCfm = (toEv?.rhvacCfm ?? 0) + prop.roomCfm;

                  return (
                    <div
                      key={prop.id}
                      className="r2m-proposal-card"
                      data-zoning-proposal={prop.roomId}
                    >
                      <div className="r2m-row-between">
                        <strong className="r2m-mono">
                          {prop.roomLabel}: {prop.fromTag} → {prop.toTag}
                        </strong>
                        <button
                          type="button"
                          className="r2m-icon-btn"
                          aria-label="Dismiss zoning proposal"
                          onClick={() => wb.cancelZoningProposal(prop.id)}
                        >
                          <X size={13} />
                        </button>
                      </div>

                      <div className="r2m-prov-grid r2m-mono">
                        <div>
                          <span className="r2m-muted">{prop.fromTag} historical peak:</span>{" "}
                          {fmtNum(fromEv?.netLoad)} Btu/h
                        </div>
                        <div>
                          <span className="r2m-muted">{prop.fromTag} provisional sum:</span>{" "}
                          <strong>{fmtNum(fromProvNet)} Btu/h</strong> ({fmtNum(fromProvCfm)} CFM)
                        </div>
                        <div>
                          <span className="r2m-muted">{prop.toTag} historical peak:</span>{" "}
                          {fmtNum(toEv?.netLoad)} Btu/h
                        </div>
                        <div>
                          <span className="r2m-muted">{prop.toTag} provisional sum:</span>{" "}
                          <strong>{fmtNum(toProvNet)} Btu/h</strong> ({fmtNum(toProvCfm)} CFM)
                        </div>
                      </div>

                      <div className="r2m-muted">
                        Prior coincident peaks retained historical — never fabricated without RHVAC.
                      </div>

                      {prop.status === "sent-to-takeoffs" ? (
                        <div className="r2m-row" data-tone="done">
                          <CheckCircle2 size={14} />
                          <span>Sent to /takeoffs for Manual J rerun · awaiting RHVAC rev</span>
                        </div>
                      ) : (
                        <Button
                          kind="commit"
                          icon={<Send size={13} />}
                          label="Send zoning proposal to /takeoffs for Manual J rerun"
                          onPress={() => wb.sendProposalToTakeoffs(prop.id)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </aside>
      </div>

      {/* BOTTOM ZONE: Synchronized Editable Terminal Balance Table */}
      <section className="r2m-card r2m-balance-table-card">
        <div className="r2m-card-head">
          <div className="r2m-row">
            <span className="r2m-kicker">
              <Scale size={13} /> Terminal Balance · {activeSystem.unit.tag} ({systemRooms.length}{" "}
              rooms)
            </span>
            <span className="r2m-muted">
              Separate OA: Supply + OA + Transfer − Return − Exhaust · Mixed OA already inside
              Supply
            </span>
          </div>
          <div className="r2m-row">
            <Button
              kind="quiet"
              label="Match supply to ManJ"
              onPress={() => wb.matchSystemTerminalsToDesign(activeSystem.unit.tag)}
            />
            <Button
              kind="quiet"
              icon={<ArrowRight size={13} />}
              label="Check in Reconcile"
              onPress={() => wb.setView("reconcile")}
            />
          </div>
        </div>

        <div
          className="r2m-table-wrap"
          tabIndex={0}
          role="region"
          aria-label="Editable terminal airflow balance table"
        >
          <table className="r2m-table">
            <thead>
              <tr>
                <th>Space</th>
                <th>OA Mode</th>
                <th className="r2m-right">ManJ</th>
                <th className="r2m-right">Supply</th>
                <th className="r2m-right">Return</th>
                <th className="r2m-right">Outdoor</th>
                <th className="r2m-right">Exhaust</th>
                <th className="r2m-right">Transfer</th>
                <th>Residual (CFM)</th>
                <th>Lock</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {systemRooms.map((r) => {
                const res = roomBalanceResidual(r);
                const isSel = r.id === selectedRoom?.id;
                const barPct = Math.min(100, Math.abs(res));
                const tone = res < -25 ? "alarm" : res !== 0 ? "caution" : "done";

                return (
                  <tr
                    key={r.id}
                    data-selected={isSel ? "true" : undefined}
                    data-balance-row={r.id}
                    onClick={() => wb.setSelectedRoomId(r.id)}
                  >
                    <td>
                      <div className="r2m-cell-stack">
                        <strong>
                          <span className="r2m-mono r2m-muted">{r.revitNumber}</span> {r.revitName}
                        </strong>
                        <span className="r2m-tiny r2m-muted">
                          {r.provenance === "simulated" ? "≈ simulated terminals · " : ""}
                          {fmtNum(r.terminalSupplyCfm / Math.max(1, r.areaSf), 2)} cfm/sf
                        </span>
                      </div>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="r2m-mode-btn r2m-mono"
                        title={
                          r.oaMode === "separate"
                            ? "Separate OA duct: added to supply in residual"
                            : "Mixed supply: OA already included inside Supply CFM"
                        }
                        onClick={() =>
                          wb.updateRoomField(r.id, {
                            oaMode: r.oaMode === "separate" ? "mixed" : "separate",
                          })
                        }
                      >
                        {r.oaMode === "separate" ? "Separate" : "Mixed"}
                      </button>
                    </td>
                    <td className="r2m-right r2m-mono r2m-muted">{r.rhvacCfm}</td>
                    <td className="r2m-right" onClick={(e) => e.stopPropagation()}>
                      <Input
                        type="number"
                        aria-label={`Supply CFM ${r.revitName}`}
                        className="r2m-num-in"
                        value={r.terminalSupplyCfm}
                        onChange={(e) =>
                          wb.setRoomSupplyConserved(
                            activeSystem.unit.tag,
                            r.id,
                            Math.max(0, Number(e.target.value) || 0),
                          )
                        }
                      />
                    </td>
                    <td className="r2m-right" onClick={(e) => e.stopPropagation()}>
                      <Input
                        type="number"
                        aria-label={`Return CFM ${r.revitName}`}
                        className="r2m-num-in"
                        value={r.terminalReturnCfm}
                        onChange={(e) =>
                          wb.updateRoomField(r.id, {
                            terminalReturnCfm: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                      />
                    </td>
                    <td className="r2m-right" onClick={(e) => e.stopPropagation()}>
                      <Input
                        type="number"
                        aria-label={`Outdoor CFM ${r.revitName}`}
                        className="r2m-num-in"
                        value={r.oaSupplyCfm}
                        onChange={(e) =>
                          wb.updateRoomField(r.id, {
                            oaSupplyCfm: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                      />
                    </td>
                    <td className="r2m-right" onClick={(e) => e.stopPropagation()}>
                      <Input
                        type="number"
                        aria-label={`Exhaust CFM ${r.revitName}`}
                        className="r2m-num-in"
                        value={r.terminalExhaustCfm}
                        onChange={(e) =>
                          wb.updateRoomField(r.id, {
                            terminalExhaustCfm: Math.max(0, Number(e.target.value) || 0),
                          })
                        }
                      />
                    </td>
                    <td className="r2m-right" onClick={(e) => e.stopPropagation()}>
                      <Input
                        type="number"
                        aria-label={`Transfer CFM ${r.revitName}`}
                        className="r2m-num-in"
                        value={r.transferAirCfm}
                        onChange={(e) =>
                          wb.updateRoomField(r.id, {
                            transferAirCfm: Number(e.target.value) || 0,
                          })
                        }
                      />
                    </td>
                    <td>
                      {/* Fixed 56px tabular-nums readout so -100 NEVER clips! */}
                      <div className="r2m-residual-cell" data-tone={tone}>
                        <span className="r2m-residual-num r2m-mono" data-residual-readout={r.id}>
                          {fmtSigned(res)}
                        </span>
                        <div className="r2m-residual-track">
                          <div className="r2m-residual-half r2m-residual-neg">
                            {res < 0 && <i style={{ width: `${barPct}%` }} />}
                          </div>
                          <span className="r2m-residual-zero" />
                          <div className="r2m-residual-half r2m-residual-pos">
                            {res > 0 && <i style={{ width: `${barPct}%` }} />}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <Button
                        kind="quiet"
                        iconOnly
                        icon={r.lockedForHoldTotal ? <Lock size={13} /> : <Unlock size={13} />}
                        label={
                          r.lockedForHoldTotal
                            ? `Unlock ${r.revitName} for Hold total`
                            : `Lock ${r.revitName} during Hold total`
                        }
                        pressed={r.lockedForHoldTotal}
                        onPress={() =>
                          wb.updateRoomField(r.id, {
                            lockedForHoldTotal: !r.lockedForHoldTotal,
                          })
                        }
                      />
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <Button
                        kind="framed"
                        label="Neutralize"
                        onPress={() => wb.neutralizeRoom(r.id)}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="r2m-card-foot r2m-row-between">
          <span>
            <strong>Zero residual = arithmetic balance only, not room pressure</strong> (envelope
            leakage &amp; door undercuts unmodeled). Mixed supply already includes OA.
          </span>
          <span className="r2m-mono">
            Σ Sup {totalSupply} · Sep OA {totalOaSep} · Ret {totalReturn} · Exh {totalExhaust} ·
            Unpaired transfer {fmtSigned(totalTransfer)} · Net {fmtSigned(totalResidual)} CFM
          </span>
        </div>
      </section>
    </div>
  );
}
