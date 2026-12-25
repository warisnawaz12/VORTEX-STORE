import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const TRON_RECEIVER = "TLGockwEBuT5mVhBCcrRYgqkzJpFVLfFtW";
const BSC_USDT = "0x55d398326f99059ff775485246999027b3197955".toLowerCase();
const BSC_RECEIVER = "0xfdae2e631d8dfd8b152bcfe47fab9e6f489c9752".toLowerCase();
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const MIN_CONFIRMATIONS = 12;

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function formatUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function verifyTron(txid: string): Promise<string> {
  if (!/^[a-fA-F0-9]{64}$/.test(txid)) throw new Error("Invalid TRC20 transaction hash.");
  const response = await fetch(`https://apilist.tronscanapi.com/api/transaction-info?hash=${txid}`);
  if (!response.ok) throw new Error("TRON verification service is unavailable. Try again shortly.");
  const tx = await response.json();
  if (!tx?.confirmed || tx?.contractRet !== "SUCCESS") {
    throw new Error("TRON transaction is not confirmed or did not succeed.");
  }
  const transfers = Array.isArray(tx.trc20TransferInfo) ? tx.trc20TransferInfo : [];
  const matching = transfers.filter((item: any) =>
    item.contract_address === TRON_USDT &&
    item.to_address === TRON_RECEIVER &&
    /^\d+$/.test(String(item.amount_str ?? ""))
  );
  const raw = matching.reduce((sum: bigint, item: any) => sum + BigInt(item.amount_str), 0n);
  if (raw < 1_000_000n) throw new Error("No qualifying USDT transfer of at least 1 USDT to our TRC20 wallet was found.");
  return formatUnits(raw, 6);
}

async function verifyBsc(txid: string): Promise<string> {
  if (!/^0x[a-fA-F0-9]{64}$/.test(txid)) throw new Error("Invalid BEP20 transaction hash.");
  const rpc = "https://bsc-dataseed.binance.org/";
  const receiptResponse = await fetch(rpc, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txid] }),
  });
  if (!receiptResponse.ok) throw new Error("BNB Smart Chain RPC is unavailable. Try again shortly.");
  const receiptPayload = await receiptResponse.json();
  const receipt = receiptPayload?.result;
  if (!receipt || receipt.status !== "0x1" || !receipt.blockNumber) {
    throw new Error("BEP20 transaction is not mined successfully.");
  }

  const blockResponse = await fetch(rpc, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] }),
  });
  if (!blockResponse.ok) throw new Error("Unable to confirm BNB Smart Chain finality.");
  const blockPayload = await blockResponse.json();
  const latest = BigInt(blockPayload?.result ?? "0x0");
  const included = BigInt(receipt.blockNumber);
  if (latest < included || latest - included + 1n < BigInt(MIN_CONFIRMATIONS)) {
    throw new Error(`BEP20 transaction needs at least ${MIN_CONFIRMATIONS} block confirmations.`);
  }

  const targetTopic = `0x${BSC_RECEIVER.slice(2).padStart(64, "0")}`;
  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  const matching = logs.filter((log: any) =>
    String(log.address ?? "").toLowerCase() === BSC_USDT &&
    String(log.topics?.[0] ?? "").toLowerCase() === TRANSFER_TOPIC &&
    String(log.topics?.[2] ?? "").toLowerCase() === targetTopic
  );
  const raw = matching.reduce((sum: bigint, log: any) => {
    const data = String(log.data ?? "");
    return /^0x[0-9a-fA-F]+$/.test(data) ? sum + BigInt(data) : sum;
  }, 0n);
  if (raw < 10n ** 18n) throw new Error("No qualifying USDT transfer of at least 1 USDT to our BEP20 wallet was found.");
  return formatUnits(raw, 18);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json(405, { error: "Method not allowed." });

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !anonKey || !serviceKey) {
      return json(500, { error: "Deposit verification is not configured on the server." });
    }

    const authorization = req.headers.get("Authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "");
    if (!token || token === authorization) return json(401, { error: "Please sign in before submitting a deposit." });

    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    if (authError || !authData.user) return json(401, { error: "Your session is invalid. Please sign in again." });

    const body = await req.json();
    const network = String(body?.network ?? "").toUpperCase();
    const txid = String(body?.txid ?? "").trim();
    if (!["TRC20", "BEP20"].includes(network)) return json(400, { error: "Unsupported deposit network." });

    const amount = network === "TRC20" ? await verifyTron(txid) : await verifyBsc(txid);
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await admin.rpc("credit_verified_deposit", {
      p_user_id: authData.user.id,
      p_network: network,
      p_txid: txid.toLowerCase(),
      p_amount: amount,
    });
    if (error) {
      if (error.code === "23505") return json(409, { error: "This transaction has already been claimed." });
      console.error("credit_verified_deposit failed:", error);
      return json(500, { error: "Deposit could not be credited. Please contact support before retrying." });
    }
    const result = Array.isArray(data) ? data[0] : data;
    return json(200, {
      success: true,
      network,
      txid: txid.toLowerCase(),
      creditedAmount: result?.credited_amount ?? amount,
      newBalance: result?.new_balance ?? null,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Deposit verification failed.";
    return json(400, { error: message });
  }
});
