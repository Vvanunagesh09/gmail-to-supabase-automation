const HANDLER = 'pollInbox';
const IMPORTED = 'Excel-Imported';
const DUPLICATE = 'Excel-Duplicate';
const INVALID = 'Excel-Needs-Review';
const MIME_BY_EXTENSION = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
};
const GRID_MIME = 'application/vnd.google-apps.spreadsheet';
const POLL_BUDGET_MS = 45000;
const START_PROPERTY = 'IMPORT_START_EPOCH';

class OfferFormatError extends Error {}

function installAutomation() {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const properties = PropertiesService.getScriptProperties();
    const config = getConfig_(properties);
    supabase_(config, '/offer_rows?select=gmail_message_id&limit=1', { method: 'get' });
    supabase_(config, '/offer_file_imports?select=file_sha256&limit=1', { method: 'get' });
    const labels = Gmail.Users.Labels.list('me').labels || [];
    for (const name of [IMPORTED, DUPLICATE, INVALID]) {
      if (!labels.some(label => label.name === name)) {
        Gmail.Users.Labels.create({ name }, 'me');
      }
    }
    if (!properties.getProperty(START_PROPERTY)) {
      properties.setProperty(START_PROPERTY, String(Math.floor(Date.now() / 1000)));
    }
    if (!ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === HANDLER)) {
      ScriptApp.newTrigger(HANDLER).timeBased().everyMinutes(1).create();
    }
    console.log('Inbox polling installed.');
  } finally {
    lock.releaseLock();
  }
}

function pollInbox() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;

  try {
    const properties = PropertiesService.getScriptProperties();
    const config = getConfig_(properties);
    const start = properties.getProperty(START_PROPERTY);
    if (!start || !/^\d+$/.test(start)) throw new Error('Run installAutomation first.');

    const query = `after:${start} has:attachment {filename:xlsx filename:xls} -label:${IMPORTED} -label:${DUPLICATE} -label:${INVALID}`;
    const options = { q: query, labelIds: ['INBOX'], maxResults: 25 };
    const firstPage = Gmail.Users.Messages.list('me', options);
    if (!firstPage.messages?.length) return;

    const labels = Gmail.Users.Labels.list('me').labels || [];
    const importedId = labels.find(label => label.name === IMPORTED)?.id;
    const duplicateId = labels.find(label => label.name === DUPLICATE)?.id;
    const invalidId = labels.find(label => label.name === INVALID)?.id;
    if (!importedId || !duplicateId || !invalidId) throw new Error('Run installAutomation to restore import labels.');

    // Snapshot IDs before applying labels, which changes the search results.
    const deadline = Date.now() + POLL_BUDGET_MS;
    const pending = [...firstPage.messages];
    let pageToken = firstPage.nextPageToken;
    while (pageToken && Date.now() < deadline && pending.length < 100) {
      const page = Gmail.Users.Messages.list('me', { ...options, pageToken });
      pending.push(...(page.messages || []));
      pageToken = page.nextPageToken;
    }

    for (const { id } of pending) {
      if (Date.now() >= deadline) break;
      try {
        const result = importMessage_(config, id);
        if (result === null) continue; // Message left the inbox after the search.
        addLabel_(id, result.allDuplicates ? duplicateId : importedId);
        console.log(`${id}: inserted ${result.insertedRows} offer row(s), skipped ${result.duplicateFiles} duplicate file(s)`);
      } catch (error) {
        if (error instanceof OfferFormatError) {
          addLabel_(id, invalidId);
          console.warn(`${id}: ${error.message}`);
        } else {
          console.error(`${id}: ${error.message}`);
        }
      }
    }
  } finally {
    lock.releaseLock();
  }
}

function importMessage_(config, id) {
  const message = Gmail.Users.Messages.get('me', id, { format: 'full' });
  if (!message.labelIds?.includes('INBOX')) return null;

  const attachments = excelParts_(message.payload);
  if (!attachments.length) throw new OfferFormatError('No .xlsx or .xls attachment found.');
  const receivedAt = new Date(Number(message.internalDate)).toISOString();
  // Validate every workbook before writing any attachment from the message.
  const workbooks = attachments.map(part => {
    const source = {
      gmail_message_id: id,
      attachment_part_id: part.partId || 'root',
      attachment_name: part.filename,
      received_at: receivedAt,
    };
    const blob = getAttachmentBlob_(id, part);
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, blob.getBytes());
    const hash = Array.from(digest, byte => (byte & 255).toString(16).padStart(2, '0')).join('');
    const rows = readWorkbook_(blob, source);
    return { source, hash, rows };
  });

  let insertedRows = 0;
  let duplicateFiles = 0;
  for (const { source, hash, rows } of workbooks) {
    const result = supabase_(config, '/rpc/import_offer_file', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({
        p_hash: hash,
        p_message_id: source.gmail_message_id,
        p_part_id: source.attachment_part_id,
        p_filename: source.attachment_name,
        p_received_at: source.received_at,
        p_rows: rows,
      }),
    });
    insertedRows += result.inserted_rows;
    if (result.status === 'duplicate') duplicateFiles++;
  }
  return { insertedRows, duplicateFiles, allDuplicates: duplicateFiles === workbooks.length };
}

function excelParts_(part) {
  const matches = /\.(xlsx|xls)$/i.test(part.filename || '') ? [part] : [];
  for (const child of part.parts || []) {
    for (const match of excelParts_(child)) matches.push(match);
  }
  return matches;
}

function getAttachmentBlob_(messageId, part) {
  const extension = part.filename.split('.').pop().toLowerCase();
  const body = part.body || {};
  const data = body.attachmentId
    ? Gmail.Users.Messages.Attachments.get('me', messageId, body.attachmentId).data
    : body.data;
  if (!data || data.length === 0) throw new OfferFormatError(`${part.filename}: attachment is empty.`);

  // The advanced Gmail service can already return Byte[] instead of REST's base64url text.
  const bytes = typeof data === 'string' ? decodeAttachment_(data, part.filename) : data;
  return Utilities.newBlob(bytes, MIME_BY_EXTENSION[extension], part.filename);
}

function readWorkbook_(blob, source) {
  const file = Drive.Files.create({ name: 'Temporary Excel import', mimeType: GRID_MIME }, blob, { fields: 'id' });
  try {
    const sheets = Sheets.Spreadsheets.get(file.id, { fields: 'sheets(properties(title))' }).sheets;
    const titles = sheets.map(sheet => sheet.properties.title);
    const ranges = titles.map(title => "'" + title.replace(/'/g, "''") + "'");
    const values = Sheets.Spreadsheets.Values.batchGet(file.id, {
      ranges,
      valueRenderOption: 'UNFORMATTED_VALUE',
      majorDimension: 'ROWS',
    }).valueRanges;

    const rows = [];
    for (let index = 0; index < titles.length; index++) {
      for (const row of offerRows_(values[index].values || [], titles[index], source)) rows.push(row);
    }
    if (!rows.length) throw new OfferFormatError(`${source.attachment_name}: no offer rows found.`);
    return rows;
  } finally {
    try {
      Drive.Files.remove(file.id);
    } catch (error) {
      console.warn(`Could not delete temporary Drive file ${file.id}: ${error.message}`);
    }
  }
}

function decodeAttachment_(data, filename) {
  // Normalize Gmail's base64url alphabet and restore any omitted padding.
  const base64 = data.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const padding = (4 - base64.length % 4) % 4;
  try {
    return Utilities.base64Decode(base64 + '='.repeat(padding));
  } catch (error) {
    throw new Error(`${filename}: could not decode Gmail attachment bytes (${error.message}).`);
  }
}

function offerRows_(values, sheetName, source) {
  const occupied = row => row.some(value => cellText_(value) !== '');
  const headerIndex = values.findIndex(occupied);
  if (headerIndex === -1) return [];

  const headers = values[headerIndex].map(value => cellText_(value).toLowerCase().replace(/\s+/g, ' '));
  const [ean, brand, description, quantity, price] = ['ean', 'brand', 'description', 'quantity', 'price (eur)']
    .map(name => headers.indexOf(name));
  const location = `${source.attachment_name} / ${sheetName}`;
  if ([ean, description, price].includes(-1)) {
    throw new OfferFormatError(`${location}: expected EAN, Description and Price (EUR) headers.`);
  }
  if ([ean, brand, description, quantity, price].some(index => index >= 0 && headers.lastIndexOf(headers[index]) !== index)) {
    throw new OfferFormatError(`${location}: duplicate offer column header.`);
  }

  const rows = [];
  for (let index = headerIndex + 1; index < values.length; index++) {
    const cells = values[index];
    if (!occupied(cells)) continue;

    const rowNumber = index + 1;
    const where = `${location} row ${rowNumber}`;
    const eanText = cellText_(cells[ean]);
    const descriptionText = cellText_(cells[description]);
    if (!/^\d+$/.test(eanText) || (typeof cells[ean] === 'number' && !Number.isSafeInteger(cells[ean]))) {
      throw new OfferFormatError(`${where}: EAN must contain digits.`);
    }
    if (!descriptionText) throw new OfferFormatError(`${where}: Description is required.`);

    const quantityText = cellText_(cells[quantity]);
    const quantityValue = quantityText === '' ? null : Number(quantityText);
    if (quantityValue !== null && (!/^\d+$/.test(quantityText) || !Number.isSafeInteger(quantityValue))) {
      throw new OfferFormatError(`${where}: Quantity must be a nonnegative integer.`);
    }
    const priceText = cellText_(cells[price]);
    const priceValue = Number(priceText);
    if (!/^\d+(\.\d+)?$/.test(priceText) || !Number.isFinite(priceValue) || priceValue >= 1e14) {
      throw new OfferFormatError(`${where}: Price (EUR) must be a nonnegative number.`);
    }

    rows.push({
      ...source,
      sheet_name: sheetName,
      source_row: rowNumber,
      ean: eanText,
      brand: cellText_(cells[brand]) || null,
      description: descriptionText,
      quantity: quantityValue,
      price_eur: priceText,
    });
  }
  return rows;
}

function cellText_(value) {
  return value == null ? '' : String(value).trim();
}

function addLabel_(messageId, labelId) {
  Gmail.Users.Messages.modify({ addLabelIds: [labelId] }, 'me', messageId);
}

function getConfig_(properties) {
  const url = (properties.getProperty('SUPABASE_URL') || '').trim().replace(/\/$/, '');
  const key = (properties.getProperty('SUPABASE_SECRET_KEY') || '').trim();
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !/^sb_secret_[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error('Set SUPABASE_URL and SUPABASE_SECRET_KEY in Project Settings → Script properties.');
  }
  return { url, key };
}

function supabase_(config, path, request) {
  const result = UrlFetchApp.fetch(config.url + '/rest/v1' + path, {
    ...request,
    headers: { apikey: config.key },
    followRedirects: false,
    muteHttpExceptions: true,
  });
  const status = result.getResponseCode();
  if (status >= 200 && status < 300) {
    return request.method === 'post' ? JSON.parse(result.getContentText()) : null;
  }

  // Log only the status and database error code to avoid disclosing sheet values.
  let code;
  try {
    code = JSON.parse(result.getContentText()).code;
  } catch (_) {
    code = null;
  }
  throw new Error(`Supabase returned HTTP ${status}${code ? ' (' + code + ')' : ''}`);
}
