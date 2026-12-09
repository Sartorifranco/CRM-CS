import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Modal } from './Modal.tsx';
import { ApiError, importContacts, type ContactImportResult, type ContactImportRow } from '../lib/api.ts';

// CSV Parser:
function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xFEFF) { // Remove BOM
    text = text.substring(1);
  }

  const lines = text.split(/\r?\n/);
  // Find the first non-empty line to detect delimiter
  let delimiter: ',' | ';' = ',';
  let firstDataLineIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim().length > 0) {
      firstDataLineIndex = i;
      break;
    }
  }

  if (firstDataLineIndex !== -1) {
    const firstNonEmptyLine = lines[firstDataLineIndex];
    if (firstNonEmptyLine.includes(';') && !firstNonEmptyLine.includes(',')) {
      delimiter = ';';
    }
  } else {
    return []; // No non-empty lines found
  }

  const result: string[][] = [];
  let currentLineBuffer = '';

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    if (currentLineBuffer.length > 0) {
      // Continue parsing a multi-line quoted field
      line = currentLineBuffer + '\n' + line;
      currentLineBuffer = '';
    }

    const fields: string[] = [];
    let inQuote = false;
    let currentField = '';
    let charIndex = 0;

    while (charIndex < line.length) {
      const char = line[charIndex];

      if (char === '"') {
        if (inQuote) {
          if (charIndex + 1 < line.length && line[charIndex + 1] === '"') {
            // Escaped quote "" -> "
            currentField += '"';
            charIndex += 2;
          } else {
            // End of quoted field
            inQuote = false;
            charIndex++;
          }
        } else {
          // Start of quoted field
          inQuote = true;
          charIndex++;
        }
      } else if (char === delimiter && !inQuote) {
        // Delimiter outside of a quote, end of field
        fields.push(currentField);
        currentField = '';
        charIndex++;
      } else {
        // Regular character or character inside a quote
        currentField += char;
        charIndex++;
      }
    }

    if (inQuote) {
      // Multi-line quoted field, buffer and continue with next line
      currentLineBuffer = line;
    } else {
      fields.push(currentField); // Push the last field of the line
      // Add row only if it's not entirely empty after trimming all fields
      if (fields.some(f => f.trim().length > 0)) {
        result.push(fields.map(f => f.trim()));
      }
    }
  }
  return result;
}

type ImportStep = 'choose' | 'review' | 'result';

interface ColumnMapping {
  name: number | null;
  phone: number | null;
  email: number | null;
  tags: number | null;
}

const MAX_ROWS_PER_FILE = 2000;

const IMPORT_ERROR_TEXT: Record<string, string> = {
  name_required: 'Falta el nombre',
  invalid_phone: 'Teléfono inválido',
  invalid_email: 'Email inválido',
  phone_or_email_required: 'Falta teléfono o email',
};

export function ContactImportModal({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: () => void }) {
  const [step, setStep] = useState<ImportStep>('choose');
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [parsedData, setParsedData] = useState<string[][] | null>(null); // Data rows only
  const [headers, setHeaders] = useState<string[]>([]);
  const [columnMap, setColumnMap] = useState<ColumnMapping>({ name: null, phone: null, email: null, tags: null });
  const [importError, setImportError] = useState<string | null>(null);
  const [importLoading, setImportLoading] = useState(false);
  const [importResult, setImportResult] = useState<ContactImportResult | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setStep('choose');
      setFileContent(null);
      setParsedData(null);
      setHeaders([]);
      setColumnMap({ name: null, phone: null, email: null, tags: null });
      setImportError(null);
      setImportLoading(false);
      setImportResult(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = ''; // Clear file input
      }
    }
  }, [open]);

  const downloadExampleCsv = () => {
    const csvContent = "nombre,telefono,email,etiquetas\nJuan Pérez,+5491112345678,juan.perez@example.com,Cliente;VIP\nMaría García,+5491187654321,maria.garcia@example.com,Prospecto|Nuevo";
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'ejemplo-contactos.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(link.href);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    setImportError(null);
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const text = e.target?.result as string;
        const parsed = parseCsv(text);

        if (parsed.length === 0) {
          setImportError('El archivo CSV está vacío o no se pudo leer.');
          return;
        }

        const rawHeaders = parsed[0];
        const dataRows = parsed.slice(1);

        if (dataRows.length > MAX_ROWS_PER_FILE) {
          setImportError(`El archivo tiene más de ${MAX_ROWS_PER_FILE} filas. Dividilo en partes.`);
          return;
        }

        setFileContent(text);
        setParsedData(dataRows);
        setHeaders(rawHeaders);
        autoMapColumns(rawHeaders);
        setStep('review');
      } catch (err) {
        setImportError('Error al leer o parsear el archivo CSV. Asegurate de que sea un formato válido.');
        console.error('CSV parse error:', err);
      }
    };
    reader.onerror = () => {
      setImportError('Error al leer el archivo.');
    };
    reader.readAsText(file);
  };

  const autoMapColumns = (currentHeaders: string[]) => {
    const newMap: ColumnMapping = { name: null, phone: null, email: null, tags: null };
    currentHeaders.forEach((header, index) => {
      const normalizedHeader = header.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); // remove accents
      if (normalizedHeader.match(/^(nombre|name)$/)) {
        newMap.name = index;
      } else if (normalizedHeader.match(/^(telefono|teléfono|celular|phone|whatsapp)$/)) {
        newMap.phone = index;
      } else if (normalizedHeader.match(/^(email|mail|correo)$/)) {
        newMap.email = index;
      } else if (normalizedHeader.match(/^(etiquetas|tags)$/)) {
        newMap.tags = index;
      }
    });
    setColumnMap(newMap);
  };

  const handleColumnMapChange = (field: keyof ColumnMapping, value: string) => {
    setColumnMap((prev) => ({ ...prev, [field]: value === '' ? null : Number(value) }));
  };

  const canImport = () => {
    const { name, phone, email } = columnMap;
    // Name is required, and at least one of phone or email
    return name !== null && (phone !== null || email !== null);
  };

  const doImport = async () => {
    if (!parsedData || !canImport()) return;

    setImportLoading(true);
    setImportError(null);

    const rowsToImport: ContactImportRow[] = parsedData
      .map((row) => {
        const contactRow: ContactImportRow = {
          name: row[columnMap.name!] || '',
        };
        if (columnMap.phone !== null && row[columnMap.phone]) {
          contactRow.phone = row[columnMap.phone];
        }
        if (columnMap.email !== null && row[columnMap.email]) {
          contactRow.email = row[columnMap.email];
        }
        if (columnMap.tags !== null && row[columnMap.tags]) {
          contactRow.tags = row[columnMap.tags].split(/[;|]/).map(tag => tag.trim()).filter(tag => tag.length > 0);
        }
        return contactRow;
      }); // sin filtrar: los índices de errors tienen que coincidir con las filas del archivo

    if (rowsToImport.length === 0) {
      setImportError('No se encontraron filas válidas para importar con los mapeos seleccionados.');
      setImportLoading(false);
      return;
    }

    try {
      const result = await importContacts(rowsToImport);
      setImportResult(result);
      setStep('result');
      onImported(); // Notify parent to reload list
    } catch (caught) {
      setImportError(caught instanceof ApiError ? caught.message : 'Error al importar contactos.');
    } finally {
      setImportLoading(false);
    }
  };

  return (
    <Modal open={open} title="Importar contactos desde CSV" onClose={onClose}>
      {step === 'choose' && (
        <>
          <label className="field" style={{ display: 'block', marginBottom: '12px' }}>
            <span>Archivo CSV</span>
            <div className="control">
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                onChange={handleFileChange}
              />
            </div>
          </label>
          <p className="muted" style={{ marginBottom: '12px' }}>
            La primera fila tiene que tener los títulos. Columnas posibles: nombre, teléfono, email, etiquetas (separadas por punto y coma).
          </p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={downloadExampleCsv}>
            Descargar ejemplo
          </button>
          {importError && <p className="form-error" role="alert" style={{ marginTop: '16px' }}>{importError}</p>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              Cancelar
            </button>
            <button type="button" className="btn btn-ink btn-sm" disabled={!fileContent || importLoading} onClick={() => setStep('review')}>
              Siguiente
            </button>
          </div>
        </>
      )}

      {step === 'review' && parsedData && headers.length > 0 && (
        <>
          <p className="muted" style={{ marginBottom: '12px' }}>
            {parsedData.length} filas encontradas. Mapeá las columnas de tu archivo a los campos de contacto.
          </p>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px', marginBottom: '16px' }}>
            <div>
              <label className="field">
                <span>Nombre *</span>
                <div className="control select">
                  <select value={columnMap.name !== null ? columnMap.name.toString() : ''} onChange={(e) => handleColumnMapChange('name', e.target.value)}>
                    <option value="">Ignorar</option>
                    {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
                  </select>
                </div>
              </label>
            </div>
            <div>
              <label className="field">
                <span>Teléfono</span>
                <div className="control select">
                  <select value={columnMap.phone !== null ? columnMap.phone.toString() : ''} onChange={(e) => handleColumnMapChange('phone', e.target.value)}>
                    <option value="">Ignorar</option>
                    {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
                  </select>
                </div>
              </label>
            </div>
            <div>
              <label className="field">
                <span>Email</span>
                <div className="control select">
                  <select value={columnMap.email !== null ? columnMap.email.toString() : ''} onChange={(e) => handleColumnMapChange('email', e.target.value)}>
                    <option value="">Ignorar</option>
                    {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
                  </select>
                </div>
              </label>
            </div>
            <div>
              <label className="field">
                <span>Etiquetas</span>
                <div className="control select">
                  <select value={columnMap.tags !== null ? columnMap.tags.toString() : ''} onChange={(e) => handleColumnMapChange('tags', e.target.value)}>
                    <option value="">Ignorar</option>
                    {headers.map((h, i) => <option key={i} value={i}>{h}</option>)}
                  </select>
                </div>
              </label>
            </div>
          </div>
          {!canImport() && (
            <p className="form-error" role="alert" style={{ marginBottom: '12px' }}>
              Debés mapear al menos el campo "Nombre" y uno de "Teléfono" o "Email".
            </p>
          )}

          <p className="muted" style={{ marginTop: '16px', marginBottom: '8px' }}>Vista previa (primeras 5 filas)</p>
          <div className="table-wrap" style={{ maxHeight: '200px', overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  {headers.map((h, i) => <th key={i}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {parsedData.slice(0, 5).map((row, rowIndex) => (
                  <tr key={rowIndex}>
                    {headers.map((_, cellIndex) => <td key={cellIndex}>{row[cellIndex] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {importError && <p className="form-error" role="alert" style={{ marginTop: '16px' }}>{importError}</p>}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setStep('choose')} disabled={importLoading}>
              Volver
            </button>
            <button type="button" className="btn btn-ink btn-sm" onClick={doImport} disabled={!canImport() || importLoading}>
              {importLoading ? 'Importando…' : 'Importar'}
            </button>
          </div>
        </>
      )}

      {step === 'result' && importResult && (
        <>
          <p style={{ marginBottom: '12px' }}>
            Se crearon {importResult.created}, se actualizaron {importResult.updated}.
          </p>

          {importResult.errors.length > 0 && (
            <>
              <p className="form-error" style={{ marginTop: '16px', marginBottom: '8px' }}>
                {importResult.errors.length === 1
                  ? '1 fila no se pudo importar:'
                  : `${importResult.errors.length} filas no se pudieron importar${importResult.errors.length > 50 ? ' (se muestran las primeras 50)' : ''}:`}
              </p>
              <div className="table-wrap" style={{ maxHeight: '200px', overflowY: 'auto' }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Fila</th>
                      <th>Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importResult.errors.slice(0, 50).map((err, index) => (
                      <tr key={index}>
                        <td>{err.row + 2}</td>
                        <td>{IMPORT_ERROR_TEXT[err.error] ?? err.error}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
            <button type="button" className="btn btn-ink btn-sm" onClick={onClose}>
              Listo
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
