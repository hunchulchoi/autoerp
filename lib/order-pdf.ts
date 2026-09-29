/**
 * 발주서 PDF 생성·파일 보관 (공고: 서버에서 사무용 프로그램 없이 PDF 생성,
 * 머리글 + 발주 정보 5개 필드 + 품목표 6개 열 + 거래조건 7개 항목).
 *
 * - pdfkit(순수 JS) + 번들 OFL 폰트로 한글을 렌더한다 — 외부 프로그램 불필요.
 * - 파일 내용은 ERP 검증을 통과한 요청 스냅샷(slipRequest) 기준.
 * - 저장소는 FileStorage 포트 — 데모는 로컬 디렉터리, 운영은 S3로 교체.
 * - 실패 시 failedStep=PDF_GENERATE를 보존하고 그 단계부터 재실행.
 */
import { existsSync, mkdirSync } from "fs";
import { readFile, rm, writeFile } from "fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import PDFDocument from "pdfkit";
import { and, asc, count, desc, eq, inArray } from "drizzle-orm";
import { schema, type Db } from "../db";
import { recordAudit } from "./audit";

type DbLike = Pick<Db, "select" | "update" | "insert" | "transaction">;

// 폰트 경로 — Next 번들에서는 import.meta.url 기준 상대경로가 깨지므로
// cwd 기준을 우선한다 (컨테이너는 Dockerfile이 /app/assets를 복사).
const FONT_PATH = (() => {
  const fromCwd = join(process.cwd(), "assets/fonts/NanumGothic.ttf");
  if (existsSync(fromCwd)) return fromCwd;
  try {
    return fileURLToPath(
      new URL("../assets/fonts/NanumGothic.ttf", import.meta.url),
    );
  } catch {
    return fromCwd;
  }
})();

export interface PdfField {
  label: string;
  value: string;
}

export interface OrderPdfModel {
  title: string;
  orderNo: string;
  /** 발주 정보 5개 필드 */
  info: PdfField[];
  /** 품목표 6개 열 */
  tableColumns: string[];
  /** 거래조건 7개 항목 */
  terms: PdfField[];
  lines: { sku: string; name: string; qty: number; unitCost: number; amount: number }[];
}

interface ModelOrder {
  orderNo: string | null;
  orderDate: string;
  deliveryDate: string | null;
  currency: string | null;
  totalAmount: number | null;
  slipNo: string | null;
}

interface ModelFactory {
  code: string;
  name: string;
  contactEmail: string;
  advanceRatio: number;
  advanceDays: number;
}

const fmt = (n: number | null | undefined) =>
  n == null ? "-" : n.toLocaleString("ko-KR");

/** 발주서 데이터 모델 — 공고 양식(정보 5·품목표 6열·거래조건 7)을 검증한다 */
export function buildOrderPdfModel(
  order: ModelOrder,
  factory: ModelFactory,
  warehouseCode: string | null,
  lines: OrderPdfModel["lines"],
): OrderPdfModel {
  if (!order.orderNo) {
    throw new Error("발주번호가 없는 건은 발주서를 만들 수 없다 — 먼저 확인");
  }
  if (lines.length === 0) throw new Error("발주 라인이 없는 건은 발주서를 만들 수 없다");
  return {
    title: "발주서",
    orderNo: order.orderNo,
    info: [
      { label: "발주번호", value: order.orderNo },
      { label: "발주일자", value: order.orderDate },
      { label: "공급공장", value: `${factory.name} (${factory.code})` },
      { label: "납기요청일", value: order.deliveryDate ?? "협의" },
      { label: "합계금액", value: `${fmt(order.totalAmount)} ${order.currency ?? "KRW"}`.trim() },
    ],
    tableColumns: ["품목코드", "품명", "수량", "단가", "금액", "비고"],
    terms: [
      { label: "결제통화", value: order.currency ?? "KRW" },
      { label: "선금 비율", value: `${Math.round(factory.advanceRatio * 100)}%` },
      { label: "선금 요청", value: `PI 접수 후 ${factory.advanceDays}일 이내` },
      { label: "납품 창고", value: warehouseCode ?? "공장 협의" },
      { label: "대금 지급", value: "납품·검수 후 익월 말 지급" },
      { label: "ERP 전표", value: order.slipNo ?? "-" },
      { label: "특기사항", value: "본 발주서는 시스템 자동 생성 문서" },
    ],
    lines,
  };
}

const MARGIN = 50;
// 합계는 본문 폭(A4 595 - 좌우 50*2 = 495) 이하여야 한다
const TABLE_COL_WIDTHS = [75, 160, 50, 70, 80, 60];
const ROW_PAD = 8;

/** 모델 → PDF 바이너리 (A4, 나눔고딕 임베드) */
export function renderOrderPdf(
  model: OrderPdfModel,
  opts: { compress?: boolean } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: MARGIN,
      compress: opts.compress ?? true,
    });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.font(FONT_PATH);
    const pageBottom = () => doc.page.maxY() - 20;
    const contentWidth = doc.page.width - MARGIN * 2;
    const newPage = () => {
      doc.addPage();
      doc.y = doc.page.margins.top;
      doc.x = MARGIN;
    };

    // 행 높이 = 가장 큰 셀 높이 — 값을 자르지 않고 셀 안에서 줄바꿈한다
    const rowHeight = (cells: string[]) => {
      doc.fontSize(9); // heightOfString은 현재 폰트 크기에 의존 — 명시한다
      return (
        Math.max(
          ...cells.map(
            (c, i) =>
              doc.heightOfString(c || " ", { width: TABLE_COL_WIDTHS[i] }),
          ),
        ) + ROW_PAD
      );
    };
    // 수량·단가·금액 열은 우측 정렬
    const RIGHT_ALIGNED = new Set([2, 3, 4]);

    const drawRow = (cells: string[]) => {
      const y = doc.y;
      let x = MARGIN;
      doc.fontSize(9);
      cells.forEach((cell, i) => {
        doc.text(cell, x, y, {
          // 우정렬 셀은 너비 끝까지 쓰면 다음 열 머리글과 붙어 보인다 —
          // 우측에 6pt 패딩을 둔다 (금액|비고 붙음 방지)
          width: TABLE_COL_WIDTHS[i] - (RIGHT_ALIGNED.has(i) ? 6 : 0),
          align: RIGHT_ALIGNED.has(i) ? "right" : "left",
        });
        x += TABLE_COL_WIDTHS[i];
      });
      doc.y = y + rowHeight(cells); // 최대 셀 높이 기준 — 행 겹침 없음
      doc.x = MARGIN;
    };
    const separator = () => {
      doc.moveTo(MARGIN, doc.y).lineTo(MARGIN + contentWidth, doc.y).stroke();
      doc.y += 4; // 구분선과 첫 행 사이 여백
    };

    const section = (title: string) => {
      if (doc.y + 30 > pageBottom()) newPage();
      doc.fontSize(11).text(title, MARGIN, doc.y, {
        width: contentWidth,
        underline: true,
      });
      doc.x = MARGIN;
      doc.moveDown(0.4);
    };

    // 머리글
    // 데모 문서임을 문서 자체에 표기 — 클라이언트 검수용 시연 파일임을 명시
    doc
      .fontSize(9)
      .fillColor("#b42318")
      .text("DEMO — 시연용 문서", { align: "right" })
      .fillColor("#000");
    doc.fontSize(22).text(model.title, { align: "center" });
    doc.moveDown(0.5);
    doc.fontSize(10).text(`문서번호: ${model.orderNo}`, { align: "right" });
    doc.moveDown();

    // 발주 정보 5개 필드
    section("■ 발주 정보");
    doc.fontSize(10);
    for (const f of model.info) {
      doc.text(`${f.label}: ${f.value}`, MARGIN, doc.y, { width: contentWidth });
    }
    doc.moveDown();

    // 품목표 6개 열 — 제목+헤더+첫 행이 한 페이지에 들어가야 시작(고립 제목 방지)
    const lineCells = (l: OrderPdfModel["lines"][number]) => [
      l.sku,
      l.name,
      String(l.qty),
      fmt(l.unitCost),
      fmt(l.amount),
      "",
    ];
    if (
      model.lines.length > 0 &&
      doc.y + 30 + rowHeight(model.tableColumns) +
        rowHeight(lineCells(model.lines[0])) >
        pageBottom()
    ) {
      newPage();
    }
    section("■ 품목 내역");
    drawRow(model.tableColumns);
    separator();
    // 새 페이지에는 헤더+구분선이 먼저 출력되므로 그 높이를 뺀 값이 한 행의 한계
    const usablePage =
      pageBottom() - doc.page.margins.top - rowHeight(model.tableColumns) - 4;
    for (const l of model.lines) {
      const cells = lineCells(l);
      const h = rowHeight(cells);
      // 한 페이지보다 긴 행은 열이 페이지에 걸쳐 찢어진다 — 렌더하지 않고
      // 거부해 PDF_GENERATE 실패 단계로 보낸다
      if (h > usablePage) {
        throw new Error(`행이 한 페이지를 넘는다 — 품목(${l.sku}) 데이터를 줄여야 한다`);
      }
      if (doc.y + h > pageBottom()) {
        newPage();
        drawRow(model.tableColumns);
        separator();
      }
      drawRow(cells);
    }
    doc.moveDown();

    // 거래조건 7개 항목 — 표 이후 x가 끝에 남으므로 좌표를 명시한다.
    // 제목+첫 항목이 함께 들어갈 수 없으면 먼저 페이지를 넘긴다(고립 제목 방지).
    doc.fontSize(10);
    const termText = (t: PdfField) => `${t.label}: ${t.value}`;
    const termHeight = (t: PdfField) =>
      doc.heightOfString(termText(t), { width: contentWidth });
    if (
      model.terms.length > 0 &&
      doc.y + 30 + termHeight(model.terms[0]) > pageBottom()
    ) {
      newPage();
    }
    section("■ 거래 조건");
    doc.fontSize(10);
    for (const t of model.terms) {
      if (doc.y + termHeight(t) > pageBottom()) newPage();
      doc.text(termText(t), MARGIN, doc.y, { width: contentWidth });
    }
    doc.end();
  });
}

/** 파일 저장소 포트 — 데모는 로컬 디렉터리, 운영은 S3로 교체 */
export interface FileStorage {
  put(key: string, body: Buffer): Promise<string>;
  /** 첨부 생성 등 저장된 파일을 다시 읽을 때 사용.
   *  signal을 주면 호출부 타임아웃 시 읽기를 취소할 수 있다 */
  get(key: string, opts?: { signal?: AbortSignal }): Promise<Buffer>;
  /** 트랜잭션 롤백 등으로 행 없이 남은 객체를 지울 때 사용(없는 키는 무시).
   *  필수 — 없으면 롤백 보상이 no-op이 되어 고아 객체가 남는다 */
  delete(key: string): Promise<void>;
}

export function createLocalFileStorage(rootDir: string): FileStorage {
  const root = resolve(rootDir);
  // key가 루트 밖(.., 절대경로)으로 나가거나 루트 디렉터리 자체를 가리키면 거부.
  // 절대경로는 루트 안을 가리켜도 거부한다 — 키는 항상 상대경로.
  // 주의: 루트 안에 외부를 가리키는 심볼릭 링크가 있으면 우회될 수 있다 —
  // 로컬 데모 저장소 한정의 가드이며 운영은 S3 등 객체 저장소로 교체한다.
  const safePath = (key: string) => {
    if (isAbsolute(key)) throw new Error(`invalid storage key: ${key}`);
    const p = resolve(root, key);
    const rel = relative(root, p);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`invalid storage key: ${key}`);
    }
    return p;
  };
  return {
    async put(key, body) {
      const path = safePath(key);
      mkdirSync(dirname(path), { recursive: true });
      await writeFile(path, body);
      return key;
    },
    async get(key, opts) {
      return readFile(safePath(key), { signal: opts?.signal });
    },
    async delete(key) {
      await rm(safePath(key), { force: true });
    },
  };
}

export interface GeneratePdfResult {
  fileId: string;
  s3Key: string;
  fileName: string;
}

/**
 * ERP_VERIFIED 건의 발주서 PDF를 생성·보관한다.
 * - 이미 PDF_READY + 파일이 있으면 기존 것을 돌려준다(멱등).
 * - 파일 행 + 상태 전이 + 감사 로그는 한 트랜잭션; 동시 생성은 하나만 성공.
 * - 실패 시 failedStep=PDF_GENERATE 보존, 재실행은 step.retried로 감사.
 */
export async function generateOrderPdf(
  db: DbLike,
  storage: FileStorage,
  orderId: string,
  actorId?: string,
): Promise<GeneratePdfResult> {
  const [order] = await db
    .select()
    .from(schema.purchaseOrders)
    .where(eq(schema.purchaseOrders.id, orderId))
    .limit(1);
  if (!order) throw new Error(`order not found: ${orderId}`);

  const existing = await db
    .select()
    .from(schema.orderFiles)
    .where(
      and(
        eq(schema.orderFiles.orderId, orderId),
        eq(schema.orderFiles.kind, "order_pdf"),
      ),
    )
    .orderBy(desc(schema.orderFiles.createdAt))
    .limit(1)
    .then((r) => r[0]);
  // 이미 연결된 발주서는 재생성하지 않고 돌려준다(멱등).
  // 파일은 있는데 상태가 ERP_VERIFIED거나 PDF_GENERATE 실패 표시가 남은 건은
  // 복구해 다음 단계 진입을 보장한다 — 후속 단계(APPROVAL_DRAFT 등)의 실패
  // 표시는 지우지 않는다.
  if (existing) {
    const healStatus = order.status === "ERP_VERIFIED";
    const clearFailure = order.failedStep === "PDF_GENERATE";
    if (healStatus || clearFailure) {
      const healed = await db
        .update(schema.purchaseOrders)
        .set({
          ...(healStatus ? { status: "PDF_READY" as const } : {}),
          ...(clearFailure ? { failedStep: null, lastError: null } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            inArray(schema.purchaseOrders.status, [
              "ERP_VERIFIED",
              "PDF_READY",
            ]),
          ),
        )
        .returning({ id: schema.purchaseOrders.id });
      if (healed.length > 0) {
        await recordAudit(db, {
          orderId,
          actorId,
          action: "pdf.generated",
          detail: { s3Key: existing.s3Key, fileName: existing.fileName, reused: true },
        });
      }
    }
    return { fileId: existing.id, s3Key: existing.s3Key, fileName: existing.fileName };
  }
  if (order.status !== "ERP_VERIFIED" && order.status !== "PDF_READY") {
    throw new Error(
      `PDF 생성은 ERP_VERIFIED(또는 파일 없는 PDF_READY 복구) 상태에서만 가능: ${order.status}`,
    );
  }
  // PDF_READY+파일 없음은 생성 커밋 직전에 죽은 건 — 복구 재생성 허용

  if (order.failedStep === "PDF_GENERATE") {
    await recordAudit(db, {
      orderId,
      actorId,
      action: "step.retried",
      detail: { step: "PDF_GENERATE" },
    });
  }

  try {
    // 검증 통과한 요청 스냅샷 기준 — 없으면(레거시) 현재 DB로 재구성
    let lines: OrderPdfModel["lines"];
    let warehouseCode: string | null = null;
    const snap = order.slipRequest as
      | { lines?: { sku: string; name: string; qty: number; unitCost: number; amount: number }[]; warehouseCode?: string | null; currency?: string | null; deliveryDate?: string | null; totalAmount?: number | null; factoryCode?: string }
      | null;
    if (snap && Array.isArray(snap.lines) && snap.lines.length > 0) {
      lines = snap.lines;
      warehouseCode = snap.warehouseCode ?? null;
    } else {
      const rows = await db
        .select({
          sku: schema.items.sku,
          name: schema.items.name,
          qty: schema.orderLines.finalQty,
          unitCost: schema.orderLines.unitCost,
          amount: schema.orderLines.lineAmount,
        })
        .from(schema.orderLines)
        .innerJoin(schema.items, eq(schema.orderLines.itemId, schema.items.id))
        .where(eq(schema.orderLines.orderId, orderId))
        .orderBy(asc(schema.orderLines.createdAt), asc(schema.orderLines.id));
      const [{ c }] = await db
        .select({ c: count() })
        .from(schema.orderLines)
        .where(eq(schema.orderLines.orderId, orderId));
      if (rows.length !== c) {
        throw new Error(`품목 기준정보가 없는 라인이 있다 — joined ${rows.length}/${c}`);
      }
      lines = rows;
    }
    // 스냅샷에 창고가 없으면 주문의 warehouseId로 보완한다
    if (!warehouseCode && order.warehouseId) {
      const [w] = await db
        .select()
        .from(schema.warehouses)
        .where(eq(schema.warehouses.id, order.warehouseId))
        .limit(1);
      warehouseCode = w?.code ?? null;
    }

    const effectiveOrder: ModelOrder = {
      orderNo: order.orderNo,
      orderDate: order.orderDate,
      deliveryDate: snap?.deliveryDate ?? order.deliveryDate,
      currency: snap?.currency ?? order.currency,
      totalAmount:
        snap?.totalAmount ??
        order.totalAmount ??
        lines.reduce((acc, l) => acc + l.amount, 0), // 합계 없으면 라인 합산
      slipNo: order.slipNo,
    };

    // 공장은 스냅샷의 factoryCode로 찾아 전표 요청과 같은 공장으로 고정한다
    const factory = snap?.factoryCode
      ? await db
          .select()
          .from(schema.factories)
          .where(eq(schema.factories.code, snap.factoryCode))
          .limit(1)
          .then((r) => r[0])
      : await db
          .select()
          .from(schema.factories)
          .where(eq(schema.factories.id, order.factoryId))
          .limit(1)
          .then((r) => r[0]);
    if (!factory) {
      throw new Error(
        `factory not found: ${snap?.factoryCode ?? order.factoryId}`,
      );
    }

    const model = buildOrderPdfModel(effectiveOrder, factory, warehouseCode, lines);
    const pdf = await renderOrderPdf(model);
    const fileName = `${order.orderNo}.pdf`;
    // 시도별 불변 키 — 동시 생성의 패자가 승자가 연결한 파일을 덮어쓰지 않는다
    const s3Key = `orders/${orderId}/${randomUUID()}-${fileName}`;
    await storage.put(s3Key, pdf);

    const saved = await db.transaction(async (tx) => {
      const upd = await tx
        .update(schema.purchaseOrders)
        .set({
          status: "PDF_READY",
          failedStep: null,
          lastError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.purchaseOrders.id, orderId),
            inArray(schema.purchaseOrders.status, [
              "ERP_VERIFIED",
              "PDF_READY",
            ]),
          ),
        )
        .returning({ id: schema.purchaseOrders.id });
      if (upd.length === 0) return null; // 상태가 바뀐 동시 호출의 패자
      // (order_id, kind) UNIQUE — 동시·복구 경로의 중복 행을 DB가 차단
      const [file] = await tx
        .insert(schema.orderFiles)
        .values({ orderId, kind: "order_pdf", s3Key, fileName })
        .onConflictDoNothing()
        .returning();
      if (!file) return null;
      await recordAudit(tx, {
        orderId,
        actorId,
        action: "pdf.generated",
        detail: { s3Key, fileName },
      });
      return file;
    });
    if (!saved) {
      const [file] = await db
        .select()
        .from(schema.orderFiles)
        .where(
          and(
            eq(schema.orderFiles.orderId, orderId),
            eq(schema.orderFiles.kind, "order_pdf"),
          ),
        )
        .orderBy(desc(schema.orderFiles.createdAt))
        .limit(1);
      if (file) return { fileId: file.id, s3Key: file.s3Key, fileName: file.fileName };
      throw new Error("PDF 생성 진입 실패 — 상태가 바뀌었다");
    }
    return { fileId: saved.id, s3Key: saved.s3Key, fileName: saved.fileName };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    try {
      await db.transaction(async (tx) => {
        // 주문 행 잠금(FOR UPDATE)으로 성공 경로와 직렬화 — 승자 트랜잭션
        // 커밋을 기다린 뒤 파일 연결 여부를 확인해야 늦은 실패가 성공 건을
        // 덮지 않는다. 쓰기 없이 잠금만 건다.
        await tx
          .select({ id: schema.purchaseOrders.id })
          .from(schema.purchaseOrders)
          .where(eq(schema.purchaseOrders.id, orderId))
          .for("update");
        // 파일이 이미 연결된 건(동시 승자가 커밋 완료)에는 실패를 기록하지 않는다
        const linked = await tx
          .select({ id: schema.orderFiles.id })
          .from(schema.orderFiles)
          .where(
            and(
              eq(schema.orderFiles.orderId, orderId),
              eq(schema.orderFiles.kind, "order_pdf"),
            ),
          )
          .limit(1);
        if (linked.length > 0) return;
        const marked = await tx
          .update(schema.purchaseOrders)
          .set({
            failedStep: "PDF_GENERATE",
            lastError: message,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.purchaseOrders.id, orderId),
              inArray(schema.purchaseOrders.status, [
                "ERP_VERIFIED",
                "PDF_READY",
              ]),
            ),
          )
          .returning({ id: schema.purchaseOrders.id });
        if (marked.length > 0) {
          await recordAudit(tx, {
            orderId,
            actorId,
            action: "pdf.failed",
            detail: { step: "PDF_GENERATE", error: message },
          });
        }
      });
    } catch (recordErr) {
      console.warn("PDF_GENERATE 실패 상태 기록 실패", orderId, recordErr);
    }
    throw e;
  }
}
