const API_ORIGIN = "https://test.ooobs.ru";

function normalizePhone(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `+7${digits}`;
  if (digits.length === 11 && /^[78]/.test(digits)) return `+7${digits.slice(1)}`;
  return null;
}

function normalizeEmail(value) {
  const email = String(value ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function contacts(values, normalize) {
  return [...new Set(values.map(normalize).filter(Boolean))];
}

async function fetchSource(source, token, fetchImpl = fetch) {
  const items = [];
  let totalPages;
  let expectedTotal;
  for (let page = 1; totalPages === undefined || page <= totalPages; page++) {
    const response = await fetchImpl(`${API_ORIGIN}/api/v3/${source}?page=${page}`, {
      headers: { "X-Auth-Token": token },
    });
    if (!response.ok) throw new Error(`${source} page ${page}: HTTP ${response.status}`);
    const body = await response.json();
    if (body.page !== page || !Array.isArray(body.items) ||
        !Number.isInteger(body.total_pages) || body.total_pages < 1 ||
        !Number.isInteger(body.total) || body.total < 0) {
      throw new Error(`${source} page ${page}: invalid pagination`);
    }
    if (totalPages === undefined) {
      totalPages = body.total_pages;
      expectedTotal = body.total;
    } else if (body.total_pages !== totalPages || body.total !== expectedTotal) {
      throw new Error(`${source} page ${page}: pagination changed during fetch`);
    }
    items.push(...body.items);
  }
  if (items.length !== expectedTotal) throw new Error(`${source}: fetched count differs from total`);
  return items;
}

function normalizeRecord(item, source) {
  if (source === "crm" && String(item.status ?? "").toLowerCase() === "spam") return null;
  const phones = contacts(source === "crm" ? [item.phone] : (item.contacts?.phones ?? []), normalizePhone);
  const emails = contacts(source === "crm" ? [item.email] : (item.contacts?.emails ?? []), normalizeEmail);
  if (!phones.length && !emails.length) return null;
  const amount = Number(source === "crm" ? item.amount : item.balance);
  if (!Number.isFinite(amount)) throw new Error(`Invalid amount in ${source}`);
  const updated = Date.parse(source === "crm" ? item.updated_at : item.changed);
  return {
    source,
    name: String(source === "crm" ? item.name : item.full_name).trim(),
    phones,
    emails,
    amount,
    updated: Number.isFinite(updated) ? updated : -Infinity,
  };
}

function makeUnionFind(size) {
  const parent = Array.from({ length: size }, (_, i) => i);
  const find = (i) => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const union = (a, b) => { parent[find(b)] = find(a); };
  return { find, union };
}

function contactMembers(records) {
  const map = new Map();
  records.forEach((record, index) => {
    for (const phone of record.phones) {
      const key = `phone:${phone}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(index);
    }
    for (const email of record.emails) {
      const key = `email:${email}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(index);
    }
  });
  return map;
}

function connectedComponents(count, members, excluded) {
  const uf = makeUnionFind(count);
  for (const [contact, indices] of members) {
    if (excluded.has(contact)) continue;
    for (let i = 1; i < indices.length; i++) uf.union(indices[0], indices[i]);
  }
  return uf;
}

function findServiceContacts(records, members) {
  // A contact used in 3+ records is only suspicious. Three records can still be
  // one person, so count independent groups after withholding all candidates.
  const candidates = new Set([...members].filter(([, indices]) => indices.length >= 3).map(([key]) => key));
  const withoutCandidates = connectedComponents(records.length, members, candidates);
  const service = new Set();
  for (const key of candidates) {
    const groups = new Set(members.get(key).map(withoutCandidates.find));
    if (groups.size >= 3) service.add(key);
  }
  return service;
}

function mergeClients(crmItems, erpItems) {
  const records = [];
  let dropped = 0;
  for (const [source, items] of [["crm", crmItems], ["erp", erpItems]]) {
    for (const item of items) {
      const record = normalizeRecord(item, source);
      if (record) records.push(record);
      else dropped++;
    }
  }

  const members = contactMembers(records);
  const service = findServiceContacts(records, members);
  const uf = connectedComponents(records.length, members, service);
  const groups = new Map();
  records.forEach((record, index) => {
    const root = uf.find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(record);
  });

  const clients = [...groups.values()].map((group) => {
    const newest = group.reduce((best, item) => item.updated > best.updated ? item : best);
    const phones = new Set();
    const emails = new Set();
    const sources = new Set();
    let amount = 0;
    for (const record of group) {
      amount += record.amount;
      sources.add(record.source);
      for (const phone of record.phones) if (!service.has(`phone:${phone}`)) phones.add(phone);
      for (const email of record.emails) if (!service.has(`email:${email}`)) emails.add(email);
    }
    return {
      name: newest.name,
      phones: [...phones].sort(),
      emails: [...emails].sort(),
      amount,
      sources: ["crm", "erp"].filter((source) => sources.has(source)),
    };
  }).filter((client) => client.amount >= 200);
  clients.sort((a, b) => a.name.localeCompare(b.name, "ru") ||
    JSON.stringify(a.phones).localeCompare(JSON.stringify(b.phones)));

  return {
    clients,
    stats: {
      crm_fetched: crmItems.length,
      erp_fetched: erpItems.length,
      records_dropped: dropped,
      duplicates_merged: records.length - groups.size,
      unique_clients: clients.length,
    },
  };
}

async function buildResult(token, fetchImpl = fetch) {
  const [crm, erp] = await Promise.all([
    fetchSource("crm", token, fetchImpl),
    fetchSource("erp", token, fetchImpl),
  ]);
  return mergeClients(crm, erp);
}

export { buildResult, fetchSource, findServiceContacts, mergeClients, normalizeEmail, normalizePhone };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" || !["/", "/result", "/result.json"].includes(url.pathname)) {
      return new Response("Not found", { status: 404 });
    }
    if (!env.OOOBS_API_TOKEN) return new Response("Source token is not configured", { status: 503 });
    try {
      const result = await buildResult(env.OOOBS_API_TOKEN);
      return Response.json(result, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      console.error("Result generation failed:", error.message);
      return new Response("Source fetch failed", { status: 502 });
    }
  },
};
