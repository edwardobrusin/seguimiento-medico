# PLAN MAESTRO DE ARQUITECTURA: ESTUDIOS CLINICOS, BIOMARCADORES E IMAGENOLOGIA

**Estado:** Diseno arquitectonico pendiente de implementacion (sin cambios aplicados en codigo ni en `schema.sql`)
**Alcance:** Modulo longitudinal de resultados de laboratorio, estudios instrumentales (ECG) e imagenologia (RX, RM)
**Ejecutor designado:** Helium (implementacion por fases 1 a 4)
**Fecha del documento:** 2026-12-31
**Base de datos objetivo:** Neon Serverless PostgreSQL (Free Tier, `0.25 CU` fijo, `512 MB` storage) + paridad PGlite (`FORCE_PGLITE=1`)
**Restriccion de datos:** Todos los ejemplos de este documento son 100% anonimizados (sin nombres reales, folios reales ni fechas de nacimiento).

---

## 1. Objetivo y Principios No Negociables

### 1.1 Objetivo Funcional

Incorporar un modulo longitudinal dedicado para registrar, normalizar, consultar y comparar a lo largo de varios anos:
- **Laboratorios clinicos heterogeneos** (distintos laboratorios, nombres abreviados, unidades variables y rangos de referencia propios de cada equipo/reactivo).
- **Sinonimia entre laboratorios** (ej. `"Glucosa en ayuno"` vs `"GLU"`, `"Creatinina sérica"` vs `"CREA"`).
- **Separacion estricta de homonimos por especimen y dimension** (ej. glucosa o proteinas en sangre vs en orina; conteos leucocitarios porcentuales `%` vs absolutos `10^3/uL`).
- **Valores no numericos y con limite de cuantificacion**: operadores `<`, `<=`, `>`, `>=` (ej. `"< 0.10"`) y resultados cualitativos o titulados (ej. `"POSITIVO 1:80"`, `"NEGATIVO"`, `"NO REACTIVO"`).
- **Estudios instrumentales y de imagenologia**: electrocardiogramas (ECG), radiografias (RX) y resonancias magneticas (RM), conservando conclusion estructurada, hallazgos clave y enlaces selectivos a archivos privados.

### 1.2 Principios No Negociables

1. **Cero impacto en `/api/command-center`:** Ninguna tabla nueva se agrega a `COMMAND_CENTER_SNAPSHOT_SQL` ni al SSR de `/`. El modulo carga datos exclusivamente bajo demanda al abrir la pestana `"Estudios"`.
2. **Cero impacto en `/api/cron/dispatch`:** No se agregan consultas, evaluadores ni jobs nuevos al preflight de 1 consulta del cron.
3. **Cero imagenes binarias en Neon:** Prohibido almacenar PDFs, DICOMs, PNGs o JPEGs en columnas `BYTEA` o base64 dentro de PostgreSQL.
4. **Cero dependencias YAML o librerias pesadas de graficas:** No se agregan parsers YAML (`js-yaml`, etc.) ni paquetes de charting (`recharts`, `chart.js`, `d3`). La ingesta usa JSON validado con `zod` y los sparklines se renderizan en SVG nativo ligero.
5. **Cero emojis en codigo, SQL, UI y documentacion.**
6. **Stealth RBAC total para `PATIENT`:** El rol `PATIENT` solo recibe lectura clinica sigilosa, sin metadatos internos (`dedup_fingerprint`, `source_hash`, `created_by`, `updated_at` internos, `aliases` tecnicos de importacion), sin endpoints administrativos y sin descargar el bundle de `StudiesAdminTools.tsx`.
7. **Transporte HTTP stateless:** Las lecturas de `GET /api/studies` usan `query()` (cliente HTTP `neon()`) sin `Pool` WebSocket, sin polling periodico y sin recarga automatica en `visibilitychange`.

---

## 2. Modelo de Datos PostgreSQL (Tablas 20 a 23 + 4 Indices)

### 2.1 Decisiones de Diseno Cerradas

1. **`specimen_type` simplificado:** Valores permitidos `('BLOOD', 'URINE', 'STOOL', 'INSTRUMENTAL', 'OTHER')`. Sangre total, suero y plasma se unifican bajo `BLOOD` para evitar duplicados artificiales entre laboratorios que etiquetan distinto la misma muestra.
2. **Unicidad de alias contextual:** En `clinical_biomarker_aliases` se impone `UNIQUE (normalized_alias, specimen_type, unit_dimension)`, permitiendo que el mismo nombre coloquial exista en contextos distintos (ej. `"glucosa"` en `BLOOD` vs `"glucosa"` en `URINE`) sin colision.
3. **Huella de deduplicacion determinista en reportes:** `dedup_fingerprint VARCHAR(160) UNIQUE NOT NULL` en `clinical_study_reports` con formato:
   - Cuando existe folio legible: `folio:<norm_lab>:<study_kind>:<norm_folio>`
   - Cuando no existe folio: `date:<norm_lab>:<study_kind>:<study_date>:<norm_title_slug>`
4. **Separacion literal vs graficable + desnormalizacion minima:**
   - En `clinical_study_results` se separa el valor literal del documento (`raw_value_text`, `value_operator`, `value_numeric`, `raw_unit`) del valor comparable en graficas (`normalized_numeric`, expresado en la `canonical_unit` del biomarcador).
   - Se desnormaliza `observed_date DATE NOT NULL` para acelerar series temporales sin hacer `JOIN` obligatorio con el encabezado del reporte.
   - Los enlaces externos viven en `attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb`.
   - FKs opcionales (`ON DELETE SET NULL`) a `clinical_events(id)` y `care_providers(id)`.
   - No se persiste `raw_payload_json` en base de datos para proteger almacenamiento y evitar duplicar datos crudos.

### 2.2 DDL Completo Idempotente (Tablas 20 a 23 + 4 Indices)

```sql
-- ============================================================================
-- MODULO PENDIENTE: ESTUDIOS CLINICOS, BIOMARCADORES E IMAGENOLOGIA
-- Tablas 20 a 23 (posteriores a patient_weight_logs = tabla 19 en schema.sql)
-- ============================================================================

-- Tabla 20: Encabezados de reportes de laboratorio, ECG e imagenologia
CREATE TABLE IF NOT EXISTS clinical_study_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    study_kind VARCHAR(24) NOT NULL
        CHECK (study_kind IN ('LAB', 'ECG', 'RX', 'RM', 'OTHER')),
    study_date DATE NOT NULL,
    lab_name VARCHAR(120) NOT NULL,
    title VARCHAR(180) NOT NULL,
    external_folio VARCHAR(80),
    dedup_fingerprint VARCHAR(160) NOT NULL UNIQUE,
    clinical_event_id UUID REFERENCES clinical_events(id) ON DELETE SET NULL,
    care_provider_id UUID REFERENCES care_providers(id) ON DELETE SET NULL,
    summary_text TEXT,
    interpretation_status VARCHAR(24) NOT NULL DEFAULT 'UNSPECIFIED'
        CHECK (interpretation_status IN ('NORMAL', 'ATTENTION', 'CRITICAL', 'UNSPECIFIED')),
    attachments_json JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(attachments_json) = 'array'),
    created_by VARCHAR(80) NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Tabla 21: Catalogo canonico de biomarcadores e indicadores instrumentales
CREATE TABLE IF NOT EXISTS clinical_biomarkers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    canonical_key VARCHAR(96) NOT NULL UNIQUE,
    display_name VARCHAR(140) NOT NULL,
    category VARCHAR(48) NOT NULL
        CHECK (category IN (
            'HEMATOLOGY', 'GLUCOSE_METABOLIC', 'RENAL_ELECTROLYTES',
            'HEPATIC', 'LIPIDS', 'INFLAMMATION_AUTOIMMUNE',
            'THYROID_HORMONES', 'DRUG_LEVELS', 'URINALYSIS',
            'STOOL', 'INSTRUMENTAL', 'OTHER'
        )),
    specimen_type VARCHAR(20) NOT NULL
        CHECK (specimen_type IN ('BLOOD', 'URINE', 'STOOL', 'INSTRUMENTAL', 'OTHER')),
    unit_dimension VARCHAR(32) NOT NULL,
    canonical_unit VARCHAR(32) NOT NULL DEFAULT '',
    value_kind VARCHAR(20) NOT NULL DEFAULT 'NUMERIC'
        CHECK (value_kind IN ('NUMERIC', 'QUALITATIVE', 'TITER', 'TEXT')),
    is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    sort_order INTEGER NOT NULL DEFAULT 100,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Tabla 22: Diccionario de alias aprendidos entre laboratorios
CREATE TABLE IF NOT EXISTS clinical_biomarker_aliases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    biomarker_id UUID NOT NULL REFERENCES clinical_biomarkers(id) ON DELETE CASCADE,
    raw_alias VARCHAR(160) NOT NULL,
    normalized_alias VARCHAR(160) NOT NULL,
    specimen_type VARCHAR(20) NOT NULL
        CHECK (specimen_type IN ('BLOOD', 'URINE', 'STOOL', 'INSTRUMENTAL', 'OTHER')),
    unit_dimension VARCHAR(32) NOT NULL,
    source_lab VARCHAR(120),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_biomarker_alias_ctx
        UNIQUE (normalized_alias, specimen_type, unit_dimension)
);

-- Tabla 23: Resultados individuales por reporte (numericos, operadores, cualitativos y texto)
CREATE TABLE IF NOT EXISTS clinical_study_results (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id UUID NOT NULL REFERENCES clinical_study_reports(id) ON DELETE CASCADE,
    biomarker_id UUID NOT NULL REFERENCES clinical_biomarkers(id) ON DELETE RESTRICT,
    observed_date DATE NOT NULL,
    raw_label VARCHAR(160) NOT NULL,
    raw_value_text VARCHAR(240) NOT NULL,
    value_operator VARCHAR(4)
        CHECK (value_operator IS NULL OR value_operator IN ('<', '<=', '>', '>=', '=')),
    value_numeric NUMERIC(14, 4),
    raw_unit VARCHAR(32) NOT NULL DEFAULT '',
    normalized_numeric NUMERIC(14, 4),
    ref_low NUMERIC(14, 4),
    ref_high NUMERIC(14, 4),
    ref_text VARCHAR(160),
    flag_status VARCHAR(16) NOT NULL DEFAULT 'UNKNOWN'
        CHECK (flag_status IN ('LOW', 'NORMAL', 'HIGH', 'ABNORMAL', 'UNKNOWN')),
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_study_result_report_biomarker
        UNIQUE (report_id, biomarker_id)
);

-- ============================================================================
-- 4 INDICES MINIMOS (SARGables, sin sobre-indexacion)
-- ============================================================================

-- 1. Listado cronologico de reportes (sub-vista "Por Reporte" y "Imagenologia y ECG")
CREATE INDEX IF NOT EXISTS idx_study_reports_date_kind
    ON clinical_study_reports (study_date DESC, study_kind);

-- 2. Series temporales por biomarcador (sparklines y detalle historico)
CREATE INDEX IF NOT EXISTS idx_study_results_biomarker_date
    ON clinical_study_results (biomarker_id, observed_date DESC);

-- 3. Carga rapida de resultados de un reporte especifico (?report_id=)
CREATE INDEX IF NOT EXISTS idx_study_results_report
    ON clinical_study_results (report_id);

-- 4. Busqueda de alias por biomarcador (panel de vigilancia y mergeBiomarkers)
CREATE INDEX IF NOT EXISTS idx_biomarker_aliases_biomarker
    ON clinical_biomarker_aliases (biomarker_id);
```

### 2.3 Estimacion de Almacenamiento (Horizonte 10 Anos)

Escenario conservador de seguimiento cronico intensivo: 10 reportes/ano de laboratorio (promedio ~35 analitos por reporte = 350 resultados/ano) + 6 estudios instrumentales/imagen por ano (18 hallazgos/ano) = **~3,680 resultados y ~160 reportes en 10 anos**.

| Tabla | Filas estimadas (10 anos) | Peso aprox. fila + indices | Tamano total estimado |
| :--- | ---: | ---: | ---: |
| `clinical_study_reports` | ~160 | ~1.2 KB | ~0.2 MB |
| `clinical_biomarkers` | ~250 | ~0.5 KB | ~0.13 MB |
| `clinical_biomarker_aliases` | ~800 | ~0.4 KB | ~0.32 MB |
| `clinical_study_results` | ~3,700 | ~0.9 KB (incl. 3 indices/PK) | ~3.33 MB |
| **Total (con holgura WAL/MVCC/paginas)** | **~4,910 filas** | — | **~4.0 – 4.5 MB** |

En el Free Tier de Neon (`512 MB` de almacenamiento), el modulo completo tras 10 anos representa **menos del 0.9%** de la cuota gratuita.

---

## 3. Contrato de Ingesta (`StudyImportPayloadV1`) y Motor Anti-Duplicados

### 3.1 Esquema JSON Estricto (`StudyImportPayloadV1`)

Regla del parser (`parseStudyImportInput(rawText)`):
- Acepta tanto **JSON puro** como un **unico bloque cercado** ```` ```json ... ``` ```` embebido dentro de una respuesta Markdown (extrae el primer bloque `json` valido, recorta espacios y valida con `zod`).
- Si existen multiples bloques `json` o el contenido no cumple `schema_version: 1`, rechaza con `DomainError(400)` sin tocar la base de datos.

```json
{
  "schema_version": 1,
  "report": {
    "study_kind": "LAB",
    "study_date": "2026-12-15",
    "lab_name": "Laboratorio Ejemplo Centro",
    "title": "Quimica Sanguinea y Biometria Hematica",
    "external_folio": "EJEMPLO-0001",
    "interpretation_status": "ATTENTION",
    "summary_text": "Resumen clinico sintetico sin datos personales.",
    "attachments": [
      {
        "label": "Reporte PDF privado",
        "kind": "PDF",
        "url": "https://drive.google.com/file/d/ID_EJEMPLO/view"
      }
    ]
  },
  "results": [
    {
      "canonical_key": "blood_glucose_conc",
      "raw_label": "Glucosa en ayuno",
      "specimen_type": "BLOOD",
      "unit_dimension": "CONCENTRATION_MASS",
      "raw_value_text": "108",
      "value_operator": null,
      "value_numeric": 108,
      "raw_unit": "mg/dL",
      "ref_low": 70,
      "ref_high": 99,
      "ref_text": "70 - 99 mg/dL",
      "flag_status": "HIGH",
      "note": null
    },
    {
      "canonical_key": "blood_crp_hs_conc",
      "raw_label": "PCR ultrasensible",
      "specimen_type": "BLOOD",
      "unit_dimension": "CONCENTRATION_MASS",
      "raw_value_text": "< 0.10",
      "value_operator": "<",
      "value_numeric": 0.10,
      "raw_unit": "mg/L",
      "ref_low": null,
      "ref_high": 1.0,
      "ref_text": "< 1.0 mg/L",
      "flag_status": "NORMAL",
      "note": "Por debajo del limite de cuantificacion."
    },
    {
      "canonical_key": "blood_ana_titer",
      "raw_label": "Anticuerpos antinucleares (ANA)",
      "specimen_type": "BLOOD",
      "unit_dimension": "TITER",
      "raw_value_text": "POSITIVO 1:80",
      "value_operator": null,
      "value_numeric": null,
      "raw_unit": "",
      "ref_low": null,
      "ref_high": null,
      "ref_text": "NEGATIVO (< 1:40)",
      "flag_status": "ABNORMAL",
      "note": "Valor cualitativo/titulado conservado como texto exacto."
    }
  ]
}
```

### 3.2 Estrategia Anti-Duplicados en 3 Capas ("50 existentes + 150 nuevos")

1. **Capa 1 — Exportacion de Catalogo Compacto desde Admin:**
   Un boton en `StudiesAdminTools.tsx` copia al portapapeles el catalogo activo en formato minimo para maximizar contexto en chats externos:
   ```json
   [
     { "key": "blood_glucose_conc", "name": "Glucosa", "specimen": "BLOOD", "unit": "mg/dL" },
     { "key": "blood_creatinine_conc", "name": "Creatinina", "specimen": "BLOOD", "unit": "mg/dL" }
   ]
   ```
2. **Capa 2 — Precedencia determinista en `dry_run_import` (solo lectura):**
   Para cada fila entrante en `results`, el motor normaliza `normalized_alias` (minusculas, sin acentos, espacios colapsados) y resuelve en este orden estricto:
   1. **Alias exacto:** coincidencia en `clinical_biomarker_aliases` por `(normalized_alias, specimen_type, unit_dimension)`.
   2. **`canonical_key` exacto:** coincidencia en `clinical_biomarkers` por `canonical_key` (verificando compatibilidad de `specimen_type` y `unit_dimension`).
   3. **Candidato ambiguo:** similitud por tokens/prefijo dentro del mismo `specimen_type` (ej. misma raiz con distinta unidad o descripcion). Se marca `REVIEW_REQUIRED` para decision humana antes de confirmar.
   4. **Nuevo biomarcador:** sin coincidencia previa; propone crear un registro en `clinical_biomarkers` usando la clave sugerida `<specimen>_<analyte>_<dim>`.
3. **Capa 3 — Aprendizaje automatico de alias en `commit_import`:**
   Dentro de una **transaccion unica** (`withTransaction()`), el commit:
   - Inserta (o actualiza si Admin confirmo reemplazo) el reporte verificando `dedup_fingerprint`.
   - Inserta en bloque los nuevos biomarcadores confirmados via **`UNNEST`**.
   - Inserta en bloque (`ON CONFLICT DO NOTHING`) los `raw_label` nuevos en `clinical_biomarker_aliases` apuntando al `biomarker_id` resuelto, de modo que futuros reportes del mismo laboratorio resuelvan en el paso 1 automaticamente.
   - Inserta en bloque los `clinical_study_results` via **`UNNEST`**, calculando `normalized_numeric` con el registro determinista de conversion de unidades en TypeScript.
   - Registra una entrada en `governance_audit_logs` con conteos (`created_biomarkers`, `learned_aliases`, `inserted_results`, `report_id`) sin duplicar el payload completo.

### 3.3 Flujo de Dry-Run Editable en 2 Fases y `mergeBiomarkers`

- **Fase 1 (`action: "dry_run_import"`, solo `ADMIN`):** Parseo, calculo de `dedup_fingerprint`, deteccion de reporte duplicado, resolucion en 3 capas y tabla editable de vista previa (permite reasignar cualquier fila a un biomarcador existente, cambiar `is_pinned` inicial, corregir valores/rangos o excluir una fila).
- **Fase 2 (`action: "commit_import"`, solo `ADMIN`):** Envia el payload confirmado con las decisiones de resolucion de la Fase 1 y persiste en transaccion unica con auditoria.
- **Mantenimiento (`action: "merge_biomarkers"`, solo `ADMIN`):** `mergeBiomarkers({ sourceBiomarkerId, targetBiomarkerId })` en transaccion unica:
  1. Reasigna `clinical_study_results` de `source` hacia `target` (si ambos existen en el mismo `report_id`, aborta con `409 Conflict` explicito para revision humana).
  2. Reasigna `clinical_biomarker_aliases` de `source` hacia `target` (`ON CONFLICT DO NOTHING`).
  3. Registra la propia `canonical_key` y `display_name` de `source` como alias de `target` para impedir que vuelva a crearse.
  4. Desactiva o elimina `source` y deja trazabilidad en `governance_audit_logs`.

---

## 4. Prompt Maestro Reutilizable para Extraccion Externa (Listo para Copiar/Pegar)

Copiar el siguiente bloque en cualquier chat externo al subir fotos o PDFs de laboratorio, ECG, RX o RM (adjuntando debajo el Catalogo Compacto exportado desde la consola Admin):

```text
Actua como un extractor clinico estructurado. Voy a adjuntar una o varias fotos o PDFs de un estudio clinico (laboratorio, ECG, radiografia RX o resonancia magnetica RM), junto con mi catalogo compacto de biomarcadores existentes en formato JSON: [{ key, name, specimen, unit }].

REGLAS ESTRICTAS:
1. Reutiliza exactamente el `canonical_key` del catalogo compacto cuando el analito coincida en significado y especimen (aunque el laboratorio lo escriba distinto o abreviado).
2. Propón un nuevo `canonical_key` en minusculas con formato `<specimen>_<analyte>_<dim>` (ej. `blood_ferritin_conc`, `urine_protein_qual`) unicamente para analitos que NO existan en el catalogo adjunto.
3. Separa estrictamente `BLOOD` (sangre, suero o plasma) de `URINE` (orina), `STOOL` (heces) e `INSTRUMENTAL` (ECG, RX, RM).
4. Nunca mezcles conteos porcentuales (`%`) con conteos absolutos (`10^3/uL` o `cel/uL`); son biomarcadores distintos.
5. Conserva operadores (`<`, `<=`, `>`, `>=`) y resultados cualitativos o titulados como texto exacto en `raw_value_text` (ejemplo: `"< 0.10"`, `"POSITIVO 1:80"`, `"NEGATIVO"`). Para cualitativos/titulados deja `value_numeric: null`.
6. Respeta exactamente los limites de referencia (`ref_low`, `ref_high`, `ref_text`) impresos en el documento adjunto. No uses rangos generales de memoria.
7. Nunca inventes, completes ni redondees valores ilegibles o recortados. Si un dato no se puede leer con certeza, marca `raw_value_text: "ILEGIBLE"`, `value_numeric: null`, `flag_status: "UNKNOWN"` y agrega una nota breve en `note`.
8. En `study_kind` usa solo: `LAB`, `ECG`, `RX`, `RM` o `OTHER`.
9. En `specimen_type` usa solo: `BLOOD`, `URINE`, `STOOL`, `INSTRUMENTAL` o `OTHER`.
10. En `interpretation_status` usa solo: `NORMAL`, `ATTENTION`, `CRITICAL` o `UNSPECIFIED`.
11. No incluyas nombres completos de pacientes, fechas de nacimiento ni direcciones en `summary_text` ni en `note`.

FORMATO DE SALIDA OBLIGATORIO:
1. Primero, entrega una tabla resumen corta de verificacion humana que incluya:
   - Total de analitos/hallazgos extraidos.
   - Lista unicamente de los analitos fuera de rango (`LOW`, `HIGH`, `ABNORMAL`) o ilegibles (`ILEGIBLE`), con columna: Analito | Valor | Rango del documento | Estado.
2. Despues, entrega UN SOLO bloque cercado ```json ... ``` cumpliendo exactamente el esquema `StudyImportPayloadV1` (`schema_version: 1`, `report`, `results`). Sin bloques JSON adicionales ni YAML.

[PEGAR AQUI EL CATALOGO COMPACTO EXPORTADO DESDE ADMIN]
```

---

## 5. Almacenamiento Selectivo de Imagenes ($0 USD/mes)

- **Estrategia oficial:** Google Drive privado familiar (sin costo mensual), referenciado unicamente mediante enlaces `https://` guardados en `clinical_study_reports.attachments_json`.
- **Criterio de uso selectivo:** Enlazar solo artefactos con valor clinico visual real:
  - Placas clave de radiografia (RX).
  - Trazos relevantes de electrocardiograma (ECG).
  - Carpeta o PDF consolidado de resonancia magnetica (RM).
  - PDF de laboratorio solo cuando se requiera respaldo visual del documento original.
- **Validacion Zod estricta para `attachments_json`:**
  - Arreglo de hasta `10` elementos por reporte.
  - Cada elemento `{ label: string (1..80), kind: "PDF" | "IMAGE" | "FOLDER" | "DICOM_LINK" | "OTHER", url: string }`.
  - Validacion de URL: protocolo obligatorio `https:`, sin credenciales embebidas y lista blanca de hosts esperados (ej. `drive.google.com`, `docs.google.com`) para evitar enlaces arbitrarios o `javascript:`.
- **Impacto en seguridad y CSP:**
  - La directiva `Content-Security-Policy` actual permanece **intacta** (`img-src 'self' data: blob:`).
  - Los archivos se abren en nueva pestana segura (`target="_blank" rel="noopener noreferrer"`), sin embeber iframes ni imagenes externas y sin exigir URLs publicas (el acceso depende de la cuenta familiar autorizada en Google Drive).
  - Consumo adicional en Neon por archivos adjuntos: **0 bytes binarios**.

---

## 6. Diseno UI/UX sin Saturacion y Stealth RBAC

### 6.1 Navegacion, Carga Lazy y Transporte

- Nueva pestana dedicada **`"Estudios"`** en `ClinicalShell.tsx` (tipo `TabId` ampliado con `"studies"`), ubicada entre `"Seguimiento"` y `"Expediente"`.
- El componente `ClinicalStudiesView.tsx` se importa con **`next/dynamic`** para no inflar el bundle inicial de `"Resumen del dia"`.
- Al abrir `"Estudios"` por primera vez, realiza un `GET /api/studies` lazy sobre cliente HTTP stateless (`cache: "no-store"`):
  - **Sin polling periodico.**
  - **Sin listener `visibilitychange`.**
  - Cargas detalladas bajo demanda: `?report_id=<uuid>` al expandir un reporte y `?biomarker_id=<uuid>` al abrir el historial de un biomarcador.

### 6.2 Jerarquia Visual en 3 Capas

1. **Capa 1 — 3 Headline Cards:**
   - Ultimo estudio registrado (fecha, tipo y laboratorio).
   - Biomarcadores fuera de rango en el corte mas reciente.
   - Estudios instrumentales/imagen registrados (ECG / RX / RM).
2. **Capa 2 — Panel de Vigilancia fijado (`is_pinned = TRUE`):**
   - Tarjetas compactas para los indicadores de seguimiento prioritario con ultimo valor, comparativa vs registro previo y **sparklines SVG nativos** (cero librerias de graficas).
3. **Capa 3 — 3 Sub-vistas ordenadas:**
   - **`Analitos`:** Buscador instantaneo por nombre o alias; acordeones **colapsados por defecto** para grupos completamente normales y expandidos solo para categorias con valores fuera de rango.
   - **`Imagenologia y ECG`:** Linea cronologica de reportes `ECG`, `RX` y `RM` con resumen clinico y botones seguros a los enlaces privados de Google Drive.
   - **`Por Reporte`:** Lista cronologica de reportes; al seleccionar uno se carga el detalle completo via `?report_id=<uuid>`.

### 6.3 Matriz Estricta `PATIENT` vs `ADMIN` (Stealth RBAC)

| Capacidad / Dato | `PATIENT` (solo lectura sigilosa) | `ADMIN` |
| :--- | :--- | :--- |
| Pestana `"Estudios"` y 3 sub-vistas | Permitido (solo lectura) | Permitido |
| Enlaces a Google Drive (`attachments_json`) | Permitido (lectura de estudios propios) | Permitido + editar/agregar |
| `dedup_fingerprint`, `created_by`, `updated_at` internos, metadatos de alias | **Ocultos / no serializados en servidor** | Visibles |
| Bundle `StudiesAdminTools.tsx` | **Excluido (`next/dynamic` condicional `isAdmin`)** | Cargado bajo demanda |
| Importar JSON (Dry-Run editable + Commit) | `403 Forbidden` | Permitido |
| Copiar Catalogo Compacto | `403 Forbidden` | Permitido |
| Fijar/desfijar biomarcadores (`is_pinned`) | `403 Forbidden` | Permitido |
| Fusionar biomarcadores (`mergeBiomarkers`) | `403 Forbidden` | Permitido |
| Eliminar reporte o resultado | `403 Forbidden` | Permitido |

---

## 7. Roadmap de Implementacion en 4 Fases para `Helium`

### Fase 1 — Esquema, Semilla y Capa de Servicio
- Agregar tablas 20 a 23 y los 4 indices en `src/lib/db/schema.sql`.
- Crear tipos de dominio en `src/lib/types/clinical-studies.ts` y validaciones Zod (`StudyImportPayloadV1`, parser JSON/Markdown cercado, `attachments_json`) en `src/lib/validation.ts` (o archivo dedicado).
- Crear semilla idempotente con ~50 biomarcadores canonicos de uso frecuente, alias comunes en laboratorios de Mexico y tabla determinista de conversion de unidades en TypeScript (sin YAML).
- Implementar `src/lib/services/clinical-studies.service.ts` con:
  - Lectura de resumen/dashboard, `?report_id=`, `?biomarker_id=` y sanitizacion sigilosa para `PATIENT`.
  - `exportCompactCatalog()`, `dryRunImport()`, `commitImport()` (con `UNNEST` y auditoria en `governance_audit_logs`), `togglePinnedBiomarker()`, `mergeBiomarkers()` y `deleteReport()`.

### Fase 2 — Route Handler `/api/studies` y Pruebas `T27`–`T28`
- Crear `src/app/api/studies/route.ts` (`dynamic = "force-dynamic"`, `preferredRegion = "iad1"`, `NO_STORE_HEADERS`):
  - `GET` con orden auth-first (`requireSession()`), sin polling y sin tocar `command-center.service.ts`.
  - `POST` con orden auth-first (`requireAdmin()`) para todas las acciones de escritura e importacion.
- Extender `scripts/verify-system.ts` sobre PGlite aislado con:
  - **`T27`:** Parsing JSON puro y bloque cercado ```` ```json ... ``` ````, deduplicacion por `dedup_fingerprint`, separacion `BLOOD` vs `URINE`, preservacion de `<`/`>` y cualitativos `"POSITIVO 1:80"`, y rechazo de URLs no-HTTPS en `attachments_json`.
  - **`T28`:** Flujo `dry_run_import` -> `commit_import` con aprendizaje de alias en segunda importacion, `mergeBiomarkers` (incluyendo conflicto `409` en mismo reporte) y aislamiento Stealth RBAC para `PATIENT`.

### Fase 3 — UI Clinica Lazy y Puente Contextual
- Crear `src/components/clinical/ClinicalStudiesView.tsx` con las 3 Headline Cards, Panel de Vigilancia con sparklines SVG nativos y las 3 sub-vistas (`Analitos`, `Imagenologia y ECG`, `Por Reporte`).
- Registrar la pestana `"Estudios"` via `next/dynamic` en `ClinicalShell.tsx` entre `"Seguimiento"` y `"Expediente"`.
- Agregar puente contextual opcional en `ClinicalEventsView.tsx` para saltar a la pestana `"Estudios"` cuando un evento clinico sea de tipo estudio/laboratorio.

### Fase 4 — Consola Admin, Documentacion y Validacion Final
- Crear `src/components/clinical/StudiesAdminTools.tsx` cargado via `next/dynamic` solo para `ADMIN`:
  - Pegado de salida de chat externo + Dry-Run editable en 2 fases.
  - Boton `"Copiar catalogo compacto"`.
  - Gestion de biomarcadores fijados (`is_pinned`) y fusion de duplicados (`mergeBiomarkers`).
- Actualizar `README.md` (tablas 20–23, ruta `/api/studies`, suite `T1`–`T28`).
- Ejecutar validacion completa antes de desplegar: `npx tsc --noEmit`, `npm run verify`, `npm run build` y chequeo de cero emojis en archivos nuevos y modificados.
