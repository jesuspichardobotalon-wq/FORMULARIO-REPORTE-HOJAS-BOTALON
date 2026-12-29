/**
 * BACKEND EN GOOGLE APPS SCRIPT
 * Sistema de Reportes Dinámico - EL BOTALÓN
 * Conexión a Google Sheets, Google Drive y Bot de Telegram (con ruteo por grupos)
 */

// =============================================================================
// 1. CONFIGURACIÓN GENERAL
// =============================================================================

// Token de tu Bot de Telegram (@Reportesformulariobotalonbot)
var BOT_TOKEN = PropertiesService.getScriptProperties().getProperty("BOT_TOKEN") || "9149895791:AAHym5YhB15TJqVXbOwAqUA6gU2XVzNPv0c";

// ID de la Hoja de Google Sheets: CONTROL Y REPORTES - EL BOTALÓN
var SPREADSHEET_ID = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID") || "1u2fkH3_IuaSZAW0NShFwDaDItGx4uXEf3X85cFykz7Q";

// ID de la Carpeta de Google Drive para respaldar fotos (Opcional, si se deja vacío crea una automáticamente)
var DRIVE_FOLDER_ID = PropertiesService.getScriptProperties().getProperty("DRIVE_FOLDER_ID") || "";

// Umbral mínimo de resmas para disparar alerta automática de stock bajo en Telegram
var UMBRAL_STOCK_BAJO = 5;

// =============================================================================
// 2. CONFIGURACIÓN DE DESTINOS POR MÓDULO (GRUPOS DE TELEGRAM Y PESTAÑAS)
// =============================================================================
// Grupo: SOPORTE Y TELECOMUNICACIONES - BOTALON ARAURE (ID: -1004374950371)
var CHAT_ID_PRINCIPAL = "-1004374950371";

var CONFIG_DESTINOS = {
  "CONTROL_HOJAS": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 26,
    sheetName: "CONTROL HOJAS"
  },
  "ASIGNACIONES": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 2,
    sheetName: "ASIGNACIONES"
  },
  "TRASLADOS_ENVIOS": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 41,
    sheetName: "TRASLADOS Y ENVÍOS"
  },
  "REPORTE_SOPORTE": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 3,
    sheetName: "SOPORTE DIARIO"
  },
  "INCIDENCIAS": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 4,
    sheetName: "INCIDENCIAS"
  },
  "INVENTARIO": {
    chatId: CHAT_ID_PRINCIPAL,
    topicId: 5,
    sheetName: "INVENTARIO"
  }
};

// =============================================================================
// 3. CONTROLADORES HTTP (doGet / doPost)
// =============================================================================

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action).toLowerCase() : "";

    if (action === "crear_hojas") {
      crearEstructuraCompletaDeGoogleSheets();
      return createJsonResponse({
        status: "exito",
        mensaje: "Estructura de todas las pestañas, Stock Hojas y Trazabilidad Global creada con éxito en Google Sheets.",
        fecha: new Date().toISOString()
      });
    }

    if (action === "trazabilidad" || action === "stock") {
      var desde = (e && e.parameter && e.parameter.desde) ? String(e.parameter.desde).trim() : "";
      var hasta = (e && e.parameter && e.parameter.hasta) ? String(e.parameter.hasta).trim() : "";
      return createJsonResponse(obtenerResumenTrazabilidad(desde, hasta));
    }

    if (action === "buscar") {
      var q = (e && e.parameter && e.parameter.q) ? String(e.parameter.q) : "";
      return createJsonResponse(buscarMovimientosTrazabilidad(q));
    }

    if (action === "resumen") {
      var resEnvio = enviarResumenProgramadoTelegram();
      return createJsonResponse({ success: true, mensaje: "Resumen enviado a Telegram", detalle: resEnvio });
    }

    if (action === "reiniciar_hojas") {
      var resReinicio = reiniciarYCargarHojasHoy();
      return createJsonResponse(resReinicio);
    }

    return createJsonResponse({
      status: "activo",
      sistema: "EL BOTALÓN - Servidor de Reportes y Trazabilidad",
      fecha: new Date().toISOString()
    });
  } catch (err) {
    return createJsonResponse({ success: false, error: err.toString() });
  }
}

function generarIdTrazabilidad(tipo) {
  var prefijos = {
    "CONTROL_HOJAS": "HOJ",
    "ASIGNACIONES": "ASG",
    "TRASLADOS_ENVIOS": "TRS",
    "REPORTE_SOPORTE": "SOP",
    "INCIDENCIAS": "INC",
    "INVENTARIO": "INV"
  };
  var pref = prefijos[tipo] || "REP";
  var ahora = new Date();
  var fecha = Utilities.formatDate(ahora, Session.getScriptTimeZone() || "America/Caracas", "yyMMdd-HHmmss");
  var rand = Math.floor(10 + Math.random() * 90);
  return pref + "-" + fecha + "-" + rand;
}

function doPost(e) {
  try {
    var raw = "";
    if (e && e.postData && e.postData.contents) {
      raw = e.postData.contents;
    } else if (e && e.parameter && e.parameter.data) {
      raw = e.parameter.data;
    }

    if (!raw) {
      return createJsonResponse({ success: false, error: "Sin datos recibidos en la petición." });
    }

    var data;
    try {
      data = JSON.parse(raw);
    } catch (parseErr) {
      return createJsonResponse({ success: false, error: "Formato JSON inválido." });
    }

    // Acción especial: actualizar estado de una Incidencia o Asignación pendiente
    if (data.accion === "ACTUALIZAR_ESTADO") {
      return createJsonResponse(actualizarEstadoPendiente(data));
    }

    var tipoReporte = data.tipo_reporte || "CONTROL_HOJAS";
    var configDestino = CONFIG_DESTINOS[tipoReporte] || CONFIG_DESTINOS["CONTROL_HOJAS"];

    // Asignar ID único de trazabilidad si no viene del cliente
    if (!data.id_trazabilidad || String(data.id_trazabilidad).trim() === "") {
      data.id_trazabilidad = generarIdTrazabilidad(tipoReporte);
    } else {
      data.id_trazabilidad = toUpperSafe(data.id_trazabilidad);
    }

    // Forzar status inicial PENDIENTE en Asignaciones e Incidencias si no viene definido
    if (tipoReporte === "ASIGNACIONES") {
      data.asig_status = "PENDIENTE";
    }
    if (tipoReporte === "INCIDENCIAS" && !data.incidencia_estado) {
      data.incidencia_estado = "PENDIENTE";
    }

    // 1. Guardar fotos en Google Drive (si fueron adjuntadas)
    var driveFolderUrl = "";
    if (data.imagenes && data.imagenes.length > 0) {
      try {
        driveFolderUrl = guardarEnGoogleDrive(data, tipoReporte);
        data.drive_url = driveFolderUrl;
      } catch (eDrive) {
        Logger.log("Error al guardar en Google Drive: " + eDrive.toString());
      }
    }

    // 2. Guardar registro en Google Sheets (pestaña del módulo + trazabilidad global)
    var sheetGuardado = false;
    try {
      sheetGuardado = registrarEnGoogleSheet(data, tipoReporte, configDestino.sheetName);
    } catch (eSheet) {
      Logger.log("Error al registrar en Google Sheet: " + eSheet.toString());
    }

    try {
      registrarEnTrazabilidadGlobal(data, tipoReporte, configDestino.sheetName);
    } catch (eTraz) {
      Logger.log("Error al registrar en Trazabilidad Global: " + eTraz.toString());
    }

    // 3. Construir mensaje formateado para Telegram
    var mensajeTelegram = buildMessage(data, tipoReporte);

    // 4. Enviar mensaje a Telegram al grupo/topic correspondiente
    var respuestaTelegram = sendTelegramMessage(mensajeTelegram, configDestino.chatId, configDestino.topicId);
    var telegramOk = false;
    var telegramError = "";
    var alertaStockEnviada = false;

    // 5. Verificar respuesta de Telegram y enviar fotos adjuntas
    try {
      var jsonResp = JSON.parse(respuestaTelegram);
      telegramOk = !!jsonResp.ok;
      if (!telegramOk) {
        telegramError = jsonResp.description || respuestaTelegram;
        Logger.log("Error Telegram sendMessage: " + telegramError);
      } else {
        if (data.imagenes && data.imagenes.length > 0) {
          var replyId = jsonResp.result.message_id;
          sendTelegramPhotos(data.imagenes, configDestino.chatId, configDestino.topicId, replyId);
        }
        // 6. Verificar alerta de stock bajo al sacar hojas de un galpón/almacén
        if (tipoReporte === "CONTROL_HOJAS" && esUbicacionAlmacenable(data.hojas_origen)) {
          alertaStockEnviada = verificarAlertaStockBajo(data, configDestino);
        }
      }
    } catch (eFoto) {
      telegramError = eFoto.toString();
      Logger.log("Error procesando respuesta/fotos Telegram: " + eFoto.toString());
    }

    return createJsonResponse({
      success: true,
      id_trazabilidad: data.id_trazabilidad,
      tipo_reporte: tipoReporte,
      sheet_guardado: sheetGuardado,
      drive_url: driveFolderUrl,
      telegram_ok: telegramOk,
      telegram_error: telegramError,
      alerta_stock_bajo: alertaStockEnviada
    });

  } catch (err) {
    Logger.log("Error general en doPost: " + err.toString());
    return createJsonResponse({ success: false, error: err.toString() });
  }
}

function createJsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// =============================================================================
// 4. CONSTRUCCIÓN DE MENSAJES Y FORMATO PARA TELEGRAM (MODO HTML ROBUSTO)
// =============================================================================

function escapeHtml(text) {
  if (text === null || text === undefined) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildMessage(data, tipo) {
  var fechaDisplay = escapeHtml((data.fecha || "N/A").replace("T", " "));
  var responsable = escapeHtml(toUpperSafe(data.responsable || "N/A"));
  var sede = escapeHtml(toUpperSafe(data.sede || "EL BOTALÓN"));
  var idTrz = escapeHtml(toUpperSafe(data.id_trazabilidad || ""));
  var driveLink = data.drive_url ? "\n📁 <b>FOTOS EN DRIVE:</b> <a href=\"" + data.drive_url + "\">ABRIR CARPETA</a>" : "";

  var titulo = "";
  var cuerpo = "";
  var tags = "#EL_BOTALON";
  var notaModulo = "";

  if (tipo === "CONTROL_HOJAS") {
    var origenHojas = toUpperSafe(data.hojas_origen || "N/A");
    var destinoHojas = toUpperSafe(data.hojas_area || "N/A");
    var loteHojas = toUpperSafe(data.hojas_lote || "");

    titulo = "📄 <b>[CONTROL DE HOJAS - TRAZABILIDAD]</b>";
    tags += " #CONTROL_HOJAS #TRAZABILIDAD";

    cuerpo =
      "📍 <b>ORIGEN:</b> " + escapeHtml(origenHojas) + "\n" +
      "🎯 <b>DESTINO:</b> " + escapeHtml(destinoHojas) + "\n" +
      "📦 <b>TIPO DE FORMATO:</b> " + escapeHtml(toUpperSafe(data.hojas_tipo || "N/A")) + "\n" +
      "🔢 <b>CANTIDAD:</b> " + escapeHtml(toUpperSafe(data.hojas_cantidad || "1")) + " (" + escapeHtml(toUpperSafe(data.hojas_unidad || "RESMAS")) + ")";

    if (loteHojas && loteHojas !== "N/A") {
      cuerpo += "\n🏷️ <b>LOTE / REFERENCIA:</b> " + escapeHtml(loteHojas);
    }

    if (data.hojas_nota) {
      notaModulo = "\n\n📝 <b>NOTA / DESCRIPCIÓN:</b>\n" + escapeHtml(toUpperSafe(data.hojas_nota));
    }

  } else if (tipo === "ASIGNACIONES") {
    titulo = "📋 <b>[CONTROL DE ASIGNACIÓN]</b>";
    tags += " #ASIGNACIONES #CONTROL";

    var lineasAsig = [];
    if (data.asig_persona && data.asig_persona !== "N/A") {
      lineasAsig.push("👤 <b>ASIGNADO A:</b> " + escapeHtml(toUpperSafe(data.asig_persona)));
    }
    if (data.asig_tipo && data.asig_tipo !== "N/A") {
      lineasAsig.push("🏷️ <b>TIPO ASIGNACIÓN:</b> " + escapeHtml(toUpperSafe(data.asig_tipo)));
    }
    lineasAsig.push("📊 <b>STATUS:</b> ⏳ " + escapeHtml(toUpperSafe(data.asig_status || "PENDIENTE")));
    if (data.asig_ubicacion && data.asig_ubicacion !== "N/A") {
      lineasAsig.push("🏢 <b>GALPÓN / UBICACIÓN:</b> " + escapeHtml(toUpperSafe(data.asig_ubicacion)));
    }
    lineasAsig.push("\n📦 <b>DESCRIPCIÓN / DETALLE:</b>\n" + escapeHtml(toUpperSafe(data.asig_descripcion || "N/A")));
    cuerpo = lineasAsig.join("\n");

    if (data.asig_nota) {
      notaModulo = "\n\n📝 <b>NOTA / OBSERVACIÓN:</b>\n" + escapeHtml(toUpperSafe(data.asig_nota));
    }

  } else if (tipo === "TRASLADOS_ENVIOS") {
    titulo = "🚚 <b>[REPORTE DE TRASLADO / ENVÍO]</b>";
    tags += " #TRASLADOS #LOGISTICA";

    cuerpo =
      "📋 <b>TIPO MOVIMIENTO:</b> " + escapeHtml(toUpperSafe(data.traslado_tipo || "N/A")) + "\n" +
      "🏷️ <b>N° GUÍA/CONTROL:</b> " + escapeHtml(toUpperSafe(data.traslado_guia || "S/G")) + "\n" +
      (data.traslado_origen && data.traslado_origen !== "N/A" ? "📍 <b>ORIGEN:</b> " + escapeHtml(toUpperSafe(data.traslado_origen)) + "\n" : "") +
      (data.traslado_destino && data.traslado_destino !== "N/A" ? "🎯 <b>DESTINO:</b> " + escapeHtml(toUpperSafe(data.traslado_destino)) + "\n" : "") +
      (data.traslado_cantidad && data.traslado_cantidad !== "N/A" ? "🔢 <b>CANTIDAD / BULTOS:</b> " + escapeHtml(toUpperSafe(data.traslado_cantidad)) + "\n" : "") +
      (data.traslado_transportista && data.traslado_transportista !== "N/A" ? "🚚 <b>TRANSPORTISTA / ENTREGA:</b> " + escapeHtml(toUpperSafe(data.traslado_transportista)) + "\n" : "") +
      "📦 <b>DESCRIPCIÓN:</b>\n" + escapeHtml(toUpperSafe(data.traslado_descripcion || "N/A"));

    if (data.traslado_nota) {
      notaModulo = "\n\n📝 <b>NOTA / OBSERVACIÓN:</b>\n" + escapeHtml(toUpperSafe(data.traslado_nota));
    }

  } else if (tipo === "REPORTE_SOPORTE") {
    titulo = "🛠️ <b>[REPORTE DIARIO DE ACTIVIDADES DE SOPORTE]</b>";
    tags += " #SOPORTE_TECNICO #ACTIVIDADES_DIARIAS";

    var detalleSoporte = "";
    if (data.soporte_area && data.soporte_area !== "N/A") {
      detalleSoporte += "🏢 <b>ÁREA / GALPÓN:</b> " + escapeHtml(toUpperSafe(data.soporte_area)) + "\n";
    }
    if (data.soporte_turno && data.soporte_turno !== "N/A" && data.soporte_turno !== "JORNADA COMPLETA") {
      detalleSoporte += "⏰ <b>TURNO:</b> " + escapeHtml(toUpperSafe(data.soporte_turno)) + "\n";
    }
    if (data.soporte_estado_sistemas && data.soporte_estado_sistemas !== "N/A" && data.soporte_estado_sistemas !== "100% OPERATIVO") {
      detalleSoporte += "📡 <b>ESTADO DE SISTEMAS:</b> " + escapeHtml(toUpperSafe(data.soporte_estado_sistemas)) + "\n";
    }
    if (detalleSoporte) detalleSoporte += "\n";

    cuerpo = detalleSoporte + "📋 <b>ACTIVIDADES REALIZADAS:</b>\n" + escapeHtml(toUpperSafe(data.soporte_actividades || "N/A"));

    if (data.soporte_nota) {
      notaModulo = "\n\n📝 <b>NOTA / DESCRIPCIÓN:</b>\n" + escapeHtml(toUpperSafe(data.soporte_nota));
    }

  } else if (tipo === "INCIDENCIAS") {
    titulo = "⚠️ <b>[REPORTE DE INCIDENCIA / AVERÍA]</b>";
    tags += " #INCIDENCIAS #SOPORTE";

    var detalleInc = "";
    if (data.incidencia_categoria && data.incidencia_categoria !== "N/A" && data.incidencia_categoria !== "GENERAL") {
      detalleInc += "📁 <b>CATEGORÍA:</b> " + escapeHtml(toUpperSafe(data.incidencia_categoria)) + "\n";
    }

    cuerpo =
      "🚨 <b>PRIORIDAD:</b> " + escapeHtml(toUpperSafe(data.incidencia_prioridad || "MEDIA")) + "\n" +
      detalleInc +
      "🏢 <b>GALPÓN / AFECTADO:</b> " + escapeHtml(toUpperSafe(data.incidencia_area || "N/A")) + "\n" +
      "📊 <b>ESTADO:</b> ⏳ " + escapeHtml(toUpperSafe(data.incidencia_estado || "PENDIENTE")) + "\n\n" +
      "🔍 <b>DESCRIPCIÓN DEL PROBLEMA:</b>\n" + escapeHtml(toUpperSafe(data.incidencia_descripcion || "N/A"));

    if (data.incidencia_solucion && data.incidencia_solucion !== "N/A" && data.incidencia_solucion !== "EN DIAGNÓSTICO") {
      cuerpo += "\n\n🔧 <b>ACCIÓN / SOLUCIÓN:</b>\n" + escapeHtml(toUpperSafe(data.incidencia_solucion));
    }

    if (data.incidencia_nota) {
      notaModulo = "\n\n📝 <b>NOTA / OBSERVACIÓN:</b>\n" + escapeHtml(toUpperSafe(data.incidencia_nota));
    }

  } else if (tipo === "INVENTARIO") {
    titulo = "📦 <b>[MOVIMIENTO DE INVENTARIO]</b>";
    tags += " #INVENTARIO #STOCK";

    var lineasInv = [];
    if (data.inv_categoria && data.inv_categoria !== "N/A" && data.inv_categoria !== "VARIOS") {
      lineasInv.push("📂 <b>CATEGORÍA:</b> " + escapeHtml(toUpperSafe(data.inv_categoria)));
    }
    if (data.inv_articulo && data.inv_articulo !== "N/A") {
      lineasInv.push("🏷️ <b>ARTÍCULO:</b> " + escapeHtml(toUpperSafe(data.inv_articulo)));
    }
    if (data.inv_cantidad && data.inv_cantidad !== "0") {
      lineasInv.push("🔢 <b>CANTIDAD:</b> " + escapeHtml(toUpperSafe(data.inv_cantidad)));
    }
    if (data.inv_origen && data.inv_origen !== "N/A") {
      lineasInv.push("📍 <b>ORIGEN:</b> " + escapeHtml(toUpperSafe(data.inv_origen)));
    }
    if (data.inv_ubicacion && data.inv_ubicacion !== "N/A") {
      lineasInv.push("🎯 <b>DESTINO / UBICACIÓN:</b> " + escapeHtml(toUpperSafe(data.inv_ubicacion)));
    }
    if (data.inv_lote && data.inv_lote !== "N/A") {
      lineasInv.push("🔖 <b>LOTE / SERIAL:</b> " + escapeHtml(toUpperSafe(data.inv_lote)));
    }
    if (data.inv_motivo && data.inv_motivo !== "N/A") {
      lineasInv.push("📝 <b>MOTIVO:</b> " + escapeHtml(toUpperSafe(data.inv_motivo)));
    }

    cuerpo = "🔄 <b>TIPO MOVIMIENTO:</b> " + escapeHtml(toUpperSafe(data.inv_tipo_mov || "N/A")) +
      (lineasInv.length > 0 ? "\n" + lineasInv.join("\n") : "");

    if (data.inv_nota) {
      notaModulo = "\n\n📝 <b>NOTA / DESCRIPCIÓN:</b>\n" + escapeHtml(toUpperSafe(data.inv_nota));
    }
  }

  var idLinea = idTrz ? "\n🔖 <b>ID TRAZABILIDAD:</b> <code>" + idTrz + "</code>" : "";

  var msg =
    "🌾 " + titulo + idLinea + "\n" +
    "🏢 <b>SEDE:</b> " + sede + "\n" +
    "──────────────────────────────\n" +
    "📅 <b>FECHA/HORA:</b> " + fechaDisplay + "\n" +
    "👤 <b>REGISTRADO POR:</b> " + responsable + "\n" +
    "──────────────────────────────\n" +
    cuerpo +
    notaModulo +
    driveLink + "\n" +
    "──────────────────────────────\n" +
    "🔍 <b>FILTROS:</b> " + tags;

  return msg;
}

function escapeMarkdown(text) {
  return escapeHtml(text);
}

// =============================================================================
// 5. REGISTRO EN GOOGLE SHEETS (MULTIPESTAÑA AUTOMÁTICA)
// =============================================================================

function getOrCreateSpreadsheet() {
  if (SPREADSHEET_ID && SPREADSHEET_ID.trim() !== "") {
    try {
      return SpreadsheetApp.openById(SPREADSHEET_ID.trim());
    } catch (e) {
      Logger.log("No se pudo abrir Spreadsheet por ID: " + e.toString());
    }
  }

  // Si está vinculado como script de hoja
  try {
    var activeSheet = SpreadsheetApp.getActiveSpreadsheet();
    if (activeSheet) return activeSheet;
  } catch (e) { }

  // Buscar o crear por nombre
  var nombreLibro = "CONTROL Y REPORTES - EL BOTALÓN";
  var archivos = DriveApp.getFilesByName(nombreLibro);
  if (archivos.hasNext()) {
    var file = archivos.next();
    return SpreadsheetApp.open(file);
  } else {
    var nuevo = SpreadsheetApp.create(nombreLibro);
    return nuevo;
  }
}

function toUpperSafe(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val.toUpperCase().trim();
  return val;
}

function toNumericSafe(val, fallback) {
  if (val === null || val === undefined || val === "") return fallback;
  var n = Number(String(val).replace(",", "."));
  return isNaN(n) ? fallback : n;
}

function cleanOptional(val, placeholders) {
  var up = toUpperSafe(val);
  if (!up) return "";
  if (placeholders && placeholders.indexOf(up) !== -1) return "";
  return up;
}

function getEsquemasModulos() {
  return [
    {
      tipo: "CONTROL_HOJAS",
      nombre: "CONTROL HOJAS",
      color: "#1a56db",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "GALPÓN / DESTINO", "TIPO DE HOJA", "UNIDAD", "CANTIDAD",
        "NOTA / DESCRIPCIÓN", "FOTOS DRIVE",
        "ID TRAZABILIDAD", "TIPO MOVIMIENTO", "ORIGEN", "LOTE / REFERENCIA"
      ]
    },
    {
      tipo: "ASIGNACIONES",
      nombre: "ASIGNACIONES",
      color: "#d97706",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "ASIGNADO A", "TIPO ASIGNACIÓN", "STATUS", "GALPÓN / UBICACIÓN",
        "DESCRIPCIÓN", "NOTA / OBSERVACIÓN", "FOTOS DRIVE", "ID TRAZABILIDAD"
      ]
    },
    {
      tipo: "TRASLADOS_ENVIOS",
      nombre: "TRASLADOS Y ENVÍOS",
      color: "#0891b2",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "TIPO MOVIMIENTO", "N° GUÍA/CONTROL", "ORIGEN", "DESTINO",
        "DESCRIPCIÓN ARTÍCULOS", "NOTA / OBSERVACIÓN", "FOTOS DRIVE",
        "ID TRAZABILIDAD", "CANTIDAD / BULTOS", "TRANSPORTISTA"
      ]
    },
    {
      tipo: "REPORTE_SOPORTE",
      nombre: "SOPORTE DIARIO",
      color: "#059669",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "TURNO", "ESTADO SISTEMAS", "ACTIVIDADES REALIZADAS",
        "NOTA / DESCRIPCIÓN", "FOTOS DRIVE", "ID TRAZABILIDAD", "ÁREA / GALPÓN"
      ]
    },
    {
      tipo: "INCIDENCIAS",
      nombre: "INCIDENCIAS",
      color: "#dc2626",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "PRIORIDAD", "CATEGORÍA", "GALPÓN / AFECTADO", "ESTADO",
        "DESCRIPCIÓN", "ACCIÓN/SOLUCIÓN", "NOTA / OBSERVACIÓN",
        "FOTOS DRIVE", "ID TRAZABILIDAD"
      ]
    },
    {
      tipo: "INVENTARIO",
      nombre: "INVENTARIO",
      color: "#7c3aed",
      headers: [
        "MARCA TEMPORAL", "FECHA/HORA REPORTE", "REGISTRADO POR", "SEDE",
        "TIPO MOVIMIENTO", "CATEGORÍA", "ARTÍCULO", "CANTIDAD",
        "UBICACIÓN / GALPÓN", "MOTIVO / USO", "NOTA / DESCRIPCIÓN",
        "FOTOS DRIVE", "ID TRAZABILIDAD", "ORIGEN", "LOTE / SERIAL"
      ]
    },
    {
      tipo: "TRAZABILIDAD_GLOBAL",
      nombre: "TRAZABILIDAD GLOBAL",
      color: "#0f172a",
      headers: [
        "ID TRAZABILIDAD", "MARCA TEMPORAL", "FECHA/HORA REPORTE", "MÓDULO",
        "TIPO MOVIMIENTO / PRIORIDAD", "ORIGEN", "DESTINO / ÁREA",
        "ARTÍCULO / DETALLE", "CANTIDAD", "UNIDAD", "LOTE / REFERENCIA",
        "STATUS", "REGISTRADO POR", "SEDE", "NOTA", "FOTOS DRIVE"
      ]
    }
  ];
}

function getEsquemaPorTipo(tipo) {
  var list = getEsquemasModulos();
  for (var i = 0; i < list.length; i++) {
    if (list[i].tipo === tipo) return list[i];
  }
  return list[0];
}

function asegurarEncabezadosPestana(ss, nombrePestana, expectedHeaders, colorHex) {
  var sheet = ss.getSheetByName(nombrePestana);
  if (!sheet) {
    sheet = ss.insertSheet(nombrePestana);
  }

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(expectedHeaders);
  } else {
    var lastCol = Math.max(sheet.getLastColumn(), 1);
    var currentHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
      return toUpperSafe(h);
    });
    var faltantes = [];
    for (var i = 0; i < expectedHeaders.length; i++) {
      if (currentHeaders.indexOf(toUpperSafe(expectedHeaders[i])) === -1) {
        faltantes.push(expectedHeaders[i]);
      }
    }
    if (faltantes.length > 0) {
      sheet.getRange(1, lastCol + 1, 1, faltantes.length).setValues([faltantes]);
    }
  }

  var totalCols = sheet.getLastColumn();
  if (totalCols > 0) {
    var headerRange = sheet.getRange(1, 1, 1, totalCols);
    headerRange.setBackground(colorHex || "#1a56db");
    headerRange.setFontColor("#ffffff");
    headerRange.setFontWeight("bold");
    headerRange.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);
  }

  return sheet;
}

function escribirFilaPorEncabezados(sheet, recordMap) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var rowValues = [];

  for (var i = 0; i < headers.length; i++) {
    var key = toUpperSafe(headers[i]);
    rowValues.push(recordMap.hasOwnProperty(key) ? recordMap[key] : "");
  }

  sheet.appendRow(rowValues);
}

function registrarEnGoogleSheet(data, tipo, nombrePestana) {
  var ss = getOrCreateSpreadsheet();
  if (!ss) return false;

  var esquema = getEsquemaPorTipo(tipo);
  var sheet = asegurarEncabezadosPestana(ss, nombrePestana || esquema.nombre, esquema.headers, esquema.color);
  var fechaReg = new Date();
  var recordMap = {
    "MARCA TEMPORAL": fechaReg,
    "FECHA/HORA REPORTE": toUpperSafe(data.fecha),
    "REGISTRADO POR": toUpperSafe(data.responsable),
    "SEDE": toUpperSafe(data.sede),
    "FOTOS DRIVE": data.drive_url || "",
    "ID TRAZABILIDAD": toUpperSafe(data.id_trazabilidad)
  };

  if (tipo === "CONTROL_HOJAS") {
    recordMap["GALPÓN / DESTINO"] = cleanOptional(data.hojas_area, ["N/A"]);
    recordMap["TIPO DE HOJA"] = toUpperSafe(data.hojas_tipo);
    recordMap["UNIDAD"] = toUpperSafe(data.hojas_unidad);
    recordMap["CANTIDAD"] = toNumericSafe(data.hojas_cantidad, 1);
    recordMap["NOTA / DESCRIPCIÓN"] = toUpperSafe(data.hojas_nota);
    recordMap["TIPO MOVIMIENTO"] = toUpperSafe(data.hojas_movimiento || "MOVIMIENTO / TRASLADO");
    recordMap["ORIGEN"] = cleanOptional(data.hojas_origen, ["N/A"]);
    recordMap["LOTE / REFERENCIA"] = cleanOptional(data.hojas_lote, ["N/A"]);

  } else if (tipo === "ASIGNACIONES") {
    recordMap["ASIGNADO A"] = cleanOptional(data.asig_persona, ["N/A"]);
    recordMap["TIPO ASIGNACIÓN"] = cleanOptional(data.asig_tipo, ["N/A"]);
    recordMap["STATUS"] = toUpperSafe(data.asig_status || "PENDIENTE");
    recordMap["GALPÓN / UBICACIÓN"] = cleanOptional(data.asig_ubicacion, ["N/A"]);
    recordMap["DESCRIPCIÓN"] = cleanOptional(data.asig_descripcion, ["N/A"]);
    recordMap["NOTA / OBSERVACIÓN"] = toUpperSafe(data.asig_nota);

  } else if (tipo === "TRASLADOS_ENVIOS") {
    recordMap["TIPO MOVIMIENTO"] = toUpperSafe(data.traslado_tipo);
    recordMap["N° GUÍA/CONTROL"] = cleanOptional(data.traslado_guia, ["N/A"]);
    recordMap["ORIGEN"] = cleanOptional(data.traslado_origen, ["N/A"]);
    recordMap["DESTINO"] = cleanOptional(data.traslado_destino, ["N/A"]);
    recordMap["DESCRIPCIÓN ARTÍCULOS"] = cleanOptional(data.traslado_descripcion, ["N/A"]);
    recordMap["NOTA / OBSERVACIÓN"] = toUpperSafe(data.traslado_nota);
    recordMap["CANTIDAD / BULTOS"] = cleanOptional(data.traslado_cantidad, ["N/A"]);
    recordMap["TRANSPORTISTA"] = cleanOptional(data.traslado_transportista, ["N/A"]);

  } else if (tipo === "REPORTE_SOPORTE") {
    recordMap["TURNO"] = cleanOptional(data.soporte_turno, ["N/A", "JORNADA COMPLETA"]);
    recordMap["ESTADO SISTEMAS"] = cleanOptional(data.soporte_estado_sistemas, ["N/A", "100% OPERATIVO"]);
    recordMap["ACTIVIDADES REALIZADAS"] = cleanOptional(data.soporte_actividades, ["N/A"]);
    recordMap["NOTA / DESCRIPCIÓN"] = toUpperSafe(data.soporte_nota);
    recordMap["ÁREA / GALPÓN"] = cleanOptional(data.soporte_area, ["N/A"]);

  } else if (tipo === "INCIDENCIAS") {
    recordMap["PRIORIDAD"] = toUpperSafe(data.incidencia_prioridad || "MEDIA");
    recordMap["CATEGORÍA"] = cleanOptional(data.incidencia_categoria, ["N/A", "GENERAL"]);
    recordMap["GALPÓN / AFECTADO"] = cleanOptional(data.incidencia_area, ["N/A"]);
    recordMap["ESTADO"] = toUpperSafe(data.incidencia_estado || "PENDIENTE");
    recordMap["DESCRIPCIÓN"] = cleanOptional(data.incidencia_descripcion, ["N/A"]);
    recordMap["ACCIÓN/SOLUCIÓN"] = cleanOptional(data.incidencia_solucion, ["N/A", "EN DIAGNÓSTICO"]);
    recordMap["NOTA / OBSERVACIÓN"] = toUpperSafe(data.incidencia_nota);

  } else if (tipo === "INVENTARIO") {
    recordMap["TIPO MOVIMIENTO"] = toUpperSafe(data.inv_tipo_mov);
    recordMap["CATEGORÍA"] = cleanOptional(data.inv_categoria, ["N/A", "VARIOS"]);
    recordMap["ARTÍCULO"] = cleanOptional(data.inv_articulo, ["N/A"]);
    recordMap["CANTIDAD"] = data.inv_cantidad ? toNumericSafe(data.inv_cantidad, "") : "";
    recordMap["UBICACIÓN / GALPÓN"] = cleanOptional(data.inv_ubicacion, ["N/A"]);
    recordMap["MOTIVO / USO"] = cleanOptional(data.inv_motivo, ["N/A"]);
    recordMap["NOTA / DESCRIPCIÓN"] = toUpperSafe(data.inv_nota);
    recordMap["ORIGEN"] = cleanOptional(data.inv_origen, ["N/A"]);
    recordMap["LOTE / SERIAL"] = cleanOptional(data.inv_lote, ["N/A"]);
  }

  escribirFilaPorEncabezados(sheet, recordMap);
  return true;
}

function registrarEnTrazabilidadGlobal(data, tipo, nombreModulo) {
  var ss = getOrCreateSpreadsheet();
  if (!ss) return false;

  var esquemaGlobal = getEsquemaPorTipo("TRAZABILIDAD_GLOBAL");
  var sheet = asegurarEncabezadosPestana(ss, esquemaGlobal.nombre, esquemaGlobal.headers, esquemaGlobal.color);

  var tipoMov = "";
  var origen = "";
  var destino = "";
  var detalle = "";
  var cantidad = "";
  var unidad = "";
  var lote = "";
  var status = "";
  var nota = "";

  if (tipo === "CONTROL_HOJAS") {
    tipoMov = toUpperSafe(data.hojas_movimiento || "MOVIMIENTO / TRASLADO");
    origen = cleanOptional(data.hojas_origen, ["N/A"]);
    destino = cleanOptional(data.hojas_area, ["N/A"]);
    detalle = toUpperSafe(data.hojas_tipo);
    cantidad = toNumericSafe(data.hojas_cantidad, 1);
    unidad = toUpperSafe(data.hojas_unidad);
    lote = cleanOptional(data.hojas_lote, ["N/A"]);
    status = "COMPLETADO";
    nota = toUpperSafe(data.hojas_nota);
  } else if (tipo === "TRASLADOS_ENVIOS") {
    tipoMov = toUpperSafe(data.traslado_tipo);
    origen = cleanOptional(data.traslado_origen, ["N/A"]);
    destino = cleanOptional(data.traslado_destino, ["N/A"]);
    detalle = cleanOptional(data.traslado_descripcion, ["N/A"]);
    cantidad = cleanOptional(data.traslado_cantidad, ["N/A"]);
    lote = cleanOptional(data.traslado_guia, ["N/A", "S/G"]);
    status = "EN TRÁNSITO / ENVIADO";
    nota = toUpperSafe(data.traslado_nota);
  } else if (tipo === "INVENTARIO") {
    tipoMov = toUpperSafe(data.inv_tipo_mov);
    origen = cleanOptional(data.inv_origen, ["N/A"]);
    destino = cleanOptional(data.inv_ubicacion, ["N/A"]);
    detalle = cleanOptional(data.inv_articulo, ["N/A"]) || cleanOptional(data.inv_nota, ["N/A"]);
    cantidad = data.inv_cantidad ? toNumericSafe(data.inv_cantidad, "") : "";
    lote = cleanOptional(data.inv_lote, ["N/A"]);
    status = "REGISTRADO";
    nota = toUpperSafe(data.inv_nota);
  } else if (tipo === "ASIGNACIONES") {
    tipoMov = cleanOptional(data.asig_tipo, ["N/A"]) || "ASIGNACIÓN";
    origen = toUpperSafe(data.responsable);
    destino = cleanOptional(data.asig_persona, ["N/A"]) || cleanOptional(data.asig_ubicacion, ["N/A"]);
    detalle = cleanOptional(data.asig_descripcion, ["N/A"]);
    status = toUpperSafe(data.asig_status || "PENDIENTE");
    nota = toUpperSafe(data.asig_nota);
  } else if (tipo === "INCIDENCIAS") {
    tipoMov = "PRIORIDAD " + toUpperSafe(data.incidencia_prioridad || "MEDIA");
    destino = cleanOptional(data.incidencia_area, ["N/A"]);
    detalle = cleanOptional(data.incidencia_descripcion, ["N/A"]);
    status = toUpperSafe(data.incidencia_estado || "PENDIENTE");
    nota = toUpperSafe(data.incidencia_nota);
  } else if (tipo === "REPORTE_SOPORTE") {
    tipoMov = "ACTIVIDAD SOPORTE";
    destino = cleanOptional(data.soporte_area, ["N/A"]) || "GENERAL";
    detalle = cleanOptional(data.soporte_actividades, ["N/A"]);
    status = "REGISTRADO";
    nota = toUpperSafe(data.soporte_nota);
  }

  escribirFilaPorEncabezados(sheet, {
    "ID TRAZABILIDAD": toUpperSafe(data.id_trazabilidad),
    "MARCA TEMPORAL": new Date(),
    "FECHA/HORA REPORTE": toUpperSafe(data.fecha),
    "MÓDULO": nombreModulo || tipo,
    "TIPO MOVIMIENTO / PRIORIDAD": tipoMov,
    "ORIGEN": origen,
    "DESTINO / ÁREA": destino,
    "ARTÍCULO / DETALLE": detalle,
    "CANTIDAD": cantidad,
    "UNIDAD": unidad,
    "LOTE / REFERENCIA": lote,
    "STATUS": status,
    "REGISTRADO POR": toUpperSafe(data.responsable),
    "SEDE": toUpperSafe(data.sede),
    "NOTA": nota,
    "FOTOS DRIVE": data.drive_url || ""
  });
  return true;
}

function esUbicacionAlmacenable(ubicacion) {
  var u = toUpperSafe(ubicacion);
  if (!u || u === "N/A" || u === "INGRESO INICIAL" || u === "ENTREGA INICIAL" || u === "PROVEEDOR / COMPRA") {
    return false;
  }
  return true;
}

function getUbicacionesOficiales() {
  var lista = [
    "ALMACÉN GALPÓN 6",
    "ALMACÉN GALPÓN 5",
    "SERVIDOR",
    "SSL",
    "COMPRAS",
    "DESPACHO"
  ];
  for (var g = 1; g <= 15; g++) {
    if (g === 6) {
      lista.push("GALPÓN 6 PCL");
    } else {
      lista.push("GALPÓN " + g);
    }
  }
  return lista;
}

function extraerMesClave(fechaReporte, marcaTemporal, tz) {
  if (fechaReporte) {
    if (Object.prototype.toString.call(fechaReporte) === "[object Date]" && !isNaN(fechaReporte.getTime())) {
      return Utilities.formatDate(fechaReporte, tz, "yyyy-MM");
    }
    var m = String(fechaReporte).match(/^(\d{4})-(\d{2})/);
    if (m) return m[1] + "-" + m[2];
  }
  if (marcaTemporal && Object.prototype.toString.call(marcaTemporal) === "[object Date]" && !isNaN(marcaTemporal.getTime())) {
    return Utilities.formatDate(marcaTemporal, tz, "yyyy-MM");
  }
  return Utilities.formatDate(new Date(), tz, "yyyy-MM");
}

function obtenerPendientes(ss) {
  var pendientes = [];
  var configs = [
    { tab: "INCIDENCIAS", tipo: "INCIDENCIAS", colEstado: "ESTADO", colArea: "GALPÓN / AFECTADO", colDesc: "DESCRIPCIÓN", colPrio: "PRIORIDAD" },
    { tab: "ASIGNACIONES", tipo: "ASIGNACIONES", colEstado: "STATUS", colArea: "GALPÓN / UBICACIÓN", colDesc: "DESCRIPCIÓN", colPrio: "ASIGNADO A" }
  ];

  for (var c = 0; c < configs.length; c++) {
    var cfg = configs[c];
    var sh = ss.getSheetByName(cfg.tab);
    if (!sh || sh.getLastRow() <= 1) continue;

    var data = sh.getDataRange().getValues();
    var hdr = data[0].map(function (h) { return toUpperSafe(h); });
    var idx = function (name) { return hdr.indexOf(name); };

    var iEst = idx(cfg.colEstado);
    var iId = idx("ID TRAZABILIDAD");
    var iFecha = idx("FECHA/HORA REPORTE");
    var iResp = idx("REGISTRADO POR");
    var iArea = idx(cfg.colArea);
    var iDesc = idx(cfg.colDesc);
    var iPrio = idx(cfg.colPrio);

    if (iEst < 0) continue;

    for (var r = data.length - 1; r >= 1; r--) {
      var est = toUpperSafe(data[r][iEst]);
      if (!est || est.indexOf("PENDIENTE") !== -1 || est.indexOf("ABIERTA") !== -1 || est.indexOf("EN PROCESO") !== -1) {
        pendientes.push({
          tipo_modulo: cfg.tipo,
          fila: r + 1,
          id: (iId >= 0 && data[r][iId]) ? toUpperSafe(data[r][iId]) : (cfg.tipo.slice(0, 3) + "-F" + (r + 1)),
          fecha: iFecha >= 0 ? String(data[r][iFecha]).replace("T", " ") : "",
          responsable: iResp >= 0 ? toUpperSafe(data[r][iResp]) : "",
          area: iArea >= 0 ? toUpperSafe(data[r][iArea]) : "",
          extra: iPrio >= 0 ? toUpperSafe(data[r][iPrio]) : "",
          detalle: iDesc >= 0 ? toUpperSafe(data[r][iDesc]) : "",
          estado: est || "PENDIENTE"
        });
      }
    }
  }
  return pendientes;
}

function extraerFechaDia(fechaReporte, marcaTemporal, tz) {
  if (fechaReporte) {
    if (Object.prototype.toString.call(fechaReporte) === "[object Date]" && !isNaN(fechaReporte.getTime())) {
      return Utilities.formatDate(fechaReporte, tz, "yyyy-MM-dd");
    }
    var m = String(fechaReporte).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return m[1] + "-" + m[2] + "-" + m[3];
  }
  if (marcaTemporal && Object.prototype.toString.call(marcaTemporal) === "[object Date]" && !isNaN(marcaTemporal.getTime())) {
    return Utilities.formatDate(marcaTemporal, tz, "yyyy-MM-dd");
  }
  return Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
}

function obtenerResumenTrazabilidad(desdeParam, hastaParam) {
  var ss = getOrCreateSpreadsheet();
  if (!ss) return { success: false, error: "No se pudo abrir el Spreadsheet." };

  var tz = Session.getScriptTimeZone() || "America/Caracas";
  var hoy = new Date();
  var mesActual = Utilities.formatDate(hoy, tz, "yyyy-MM");
  var primerDiaMes = mesActual + "-01";
  var hoyStr = Utilities.formatDate(hoy, tz, "yyyy-MM-dd");
  var filtroDesde = (desdeParam && /^\d{4}-\d{2}-\d{2}$/.test(desdeParam)) ? desdeParam : primerDiaMes;
  var filtroHasta = (hastaParam && /^\d{4}-\d{2}-\d{2}$/.test(hastaParam)) ? hastaParam : hoyStr;

  var mesesSet = {};
  mesesSet[mesActual] = true;

  var stockMap = {};
  var stockAreaUnitMap = {}; // ubicacion||unidad -> { ubicacion, unidad, entradas, salidas }
  var mensualMap = {}; // mesKey -> { ubicacion||unidad: { ubicacion, unidad, recibido, enviado } }
  var rangoMap = {}; // ubicacion||unidad -> { ubicacion, unidad, recibido, enviado }
  var unidadesSet = { "RESMAS": true };
  var ultimosHojas = [];
  var sheetHojas = ss.getSheetByName("CONTROL HOJAS");

  if (sheetHojas && sheetHojas.getLastRow() > 1) {
    var dataHojas = sheetHojas.getDataRange().getValues();
    var headersHojas = dataHojas[0].map(function (h) { return toUpperSafe(h); });
    var idx = function (name) { return headersHojas.indexOf(name); };

    var iMarca = idx("MARCA TEMPORAL");
    var iFecha = idx("FECHA/HORA REPORTE");
    var iResp = idx("REGISTRADO POR");
    var iDest = idx("GALPÓN / DESTINO");
    var iTipo = idx("TIPO DE HOJA");
    var iUnid = idx("UNIDAD");
    var iCant = idx("CANTIDAD");
    var iId = idx("ID TRAZABILIDAD");
    var iMov = idx("TIPO MOVIMIENTO");
    var iOrig = idx("ORIGEN");
    var iLote = idx("LOTE / REFERENCIA");

    for (var r = 1; r < dataHojas.length; r++) {
      var row = dataHojas[r];
      var dest = iDest >= 0 ? toUpperSafe(row[iDest]) : "";
      var orig = iOrig >= 0 ? toUpperSafe(row[iOrig]) : "";
      var tipoHoja = iTipo >= 0 ? toUpperSafe(row[iTipo]) : "";
      var unidad = (iUnid >= 0 && row[iUnid]) ? toUpperSafe(row[iUnid]) : "RESMAS";
      var cant = iCant >= 0 ? toNumericSafe(row[iCant], 0) : 0;
      var mov = iMov >= 0 ? toUpperSafe(row[iMov]) : "";
      var fechaDia = extraerFechaDia(iFecha >= 0 ? row[iFecha] : "", iMarca >= 0 ? row[iMarca] : "", tz);
      var mesKey = fechaDia.slice(0, 7);
      var enRango = (fechaDia >= filtroDesde && fechaDia <= filtroHasta);

      if (!tipoHoja || cant <= 0) continue;

      unidadesSet[unidad] = true;
      mesesSet[mesKey] = true;
      if (!mensualMap[mesKey]) mensualMap[mesKey] = {};

      if (esUbicacionAlmacenable(dest)) {
        var keyDest = dest + "||" + tipoHoja + "||" + unidad;
        if (!stockMap[keyDest]) {
          stockMap[keyDest] = { ubicacion: dest, tipo: tipoHoja, unidad: unidad, entradas: 0, salidas: 0, disponible: 0 };
        }
        stockMap[keyDest].entradas += cant;

        var keyAU_Dest = dest + "||" + unidad;
        if (!stockAreaUnitMap[keyAU_Dest]) {
          stockAreaUnitMap[keyAU_Dest] = { ubicacion: dest, unidad: unidad, entradas: 0, salidas: 0 };
        }
        stockAreaUnitMap[keyAU_Dest].entradas += cant;

        if (!mensualMap[mesKey][keyAU_Dest]) {
          mensualMap[mesKey][keyAU_Dest] = { ubicacion: dest, unidad: unidad, recibido: 0, enviado: 0 };
        }
        mensualMap[mesKey][keyAU_Dest].recibido += cant;

        if (enRango) {
          if (!rangoMap[keyAU_Dest]) {
            rangoMap[keyAU_Dest] = { ubicacion: dest, unidad: unidad, recibido: 0, enviado: 0 };
          }
          rangoMap[keyAU_Dest].recibido += cant;
        }
      }

      if (esUbicacionAlmacenable(orig)) {
        var keyOrig = orig + "||" + tipoHoja + "||" + unidad;
        if (!stockMap[keyOrig]) {
          stockMap[keyOrig] = { ubicacion: orig, tipo: tipoHoja, unidad: unidad, entradas: 0, salidas: 0, disponible: 0 };
        }
        stockMap[keyOrig].salidas += cant;

        var keyAU_Orig = orig + "||" + unidad;
        if (!stockAreaUnitMap[keyAU_Orig]) {
          stockAreaUnitMap[keyAU_Orig] = { ubicacion: orig, unidad: unidad, entradas: 0, salidas: 0 };
        }
        stockAreaUnitMap[keyAU_Orig].salidas += cant;

        if (!mensualMap[mesKey][keyAU_Orig]) {
          mensualMap[mesKey][keyAU_Orig] = { ubicacion: orig, unidad: unidad, recibido: 0, enviado: 0 };
        }
        mensualMap[mesKey][keyAU_Orig].enviado += cant;

        if (enRango) {
          if (!rangoMap[keyAU_Orig]) {
            rangoMap[keyAU_Orig] = { ubicacion: orig, unidad: unidad, recibido: 0, enviado: 0 };
          }
          rangoMap[keyAU_Orig].enviado += cant;
        }
      }

      ultimosHojas.push({
        id: iId >= 0 ? toUpperSafe(row[iId]) : ("FILA-" + (r + 1)),
        fecha: iFecha >= 0 ? String(row[iFecha]).replace("T", " ") : "",
        modulo: "CONTROL HOJAS",
        tipo_mov: mov || "DESPACHO",
        origen: orig || "ALMACÉN / PROVEEDOR",
        destino: dest || "N/A",
        detalle: tipoHoja,
        cantidad: cant + " " + unidad,
        lote: iLote >= 0 ? toUpperSafe(row[iLote]) : "",
        responsable: iResp >= 0 ? toUpperSafe(row[iResp]) : ""
      });
    }
  }

  var stockLista = [];
  var keys = Object.keys(stockMap);
  for (var k = 0; k < keys.length; k++) {
    var item = stockMap[keys[k]];
    item.disponible = item.entradas - item.salidas;
    stockLista.push(item);
  }
  stockLista.sort(function (a, b) {
    if (a.ubicacion !== b.ubicacion) return a.ubicacion.localeCompare(b.ubicacion);
    return a.tipo.localeCompare(b.tipo);
  });

  var stockPorArea = [];
  var auKeys = Object.keys(stockAreaUnitMap);
  for (var a = 0; a < auKeys.length; a++) {
    var auItem = stockAreaUnitMap[auKeys[a]];
    stockPorArea.push({
      ubicacion: auItem.ubicacion,
      unidad: auItem.unidad,
      entradas: auItem.entradas,
      salidas: auItem.salidas,
      disponible: auItem.entradas - auItem.salidas
    });
  }
  stockPorArea.sort(function (x, y) { return x.ubicacion.localeCompare(y.ubicacion); });

  var consumoMensual = {};
  var mesesOrdenados = Object.keys(mesesSet).sort().reverse();
  for (var m = 0; m < mesesOrdenados.length; m++) {
    var mk = mesesOrdenados[m];
    var objMes = mensualMap[mk] || {};
    var filasMes = [];
    var unionKeys = {};
    var ak1 = Object.keys(objMes);
    for (var i1 = 0; i1 < ak1.length; i1++) unionKeys[ak1[i1]] = true;
    for (var i2 = 0; i2 < auKeys.length; i2++) unionKeys[auKeys[i2]] = true;

    var todasKeys = Object.keys(unionKeys).sort();
    for (var u = 0; u < todasKeys.length; u++) {
      var ku = todasKeys[u];
      var parts = ku.split("||");
      var recMes = objMes[ku] ? objMes[ku].recibido : 0;
      var envMes = objMes[ku] ? objMes[ku].enviado : 0;
      var dispActual = stockAreaUnitMap[ku] ? (stockAreaUnitMap[ku].entradas - stockAreaUnitMap[ku].salidas) : 0;
      if (recMes > 0 || envMes > 0 || dispActual !== 0) {
        filasMes.push({
          ubicacion: parts[0],
          unidad: parts[1] || "RESMAS",
          recibido: recMes,
          enviado: envMes,
          disponible: dispActual
        });
      }
    }
    consumoMensual[mk] = filasMes;
  }

  var movimientos = [];
  var sheetGlobal = ss.getSheetByName("TRAZABILIDAD GLOBAL");
  if (sheetGlobal && sheetGlobal.getLastRow() > 1) {
    var dataGlob = sheetGlobal.getDataRange().getValues();
    var hdrGlob = dataGlob[0].map(function (h) { return toUpperSafe(h); });
    var gIdx = function (name) { return hdrGlob.indexOf(name); };
    var start = Math.max(1, dataGlob.length - 15);
    for (var g = dataGlob.length - 1; g >= start; g--) {
      var gr = dataGlob[g];
      movimientos.push({
        id: gIdx("ID TRAZABILIDAD") >= 0 ? toUpperSafe(gr[gIdx("ID TRAZABILIDAD")]) : "",
        fecha: gIdx("FECHA/HORA REPORTE") >= 0 ? String(gr[gIdx("FECHA/HORA REPORTE")]).replace("T", " ") : "",
        modulo: gIdx("MÓDULO") >= 0 ? toUpperSafe(gr[gIdx("MÓDULO")]) : "",
        tipo_mov: gIdx("TIPO MOVIMIENTO / PRIORIDAD") >= 0 ? toUpperSafe(gr[gIdx("TIPO MOVIMIENTO / PRIORIDAD")]) : "",
        origen: gIdx("ORIGEN") >= 0 ? toUpperSafe(gr[gIdx("ORIGEN")]) : "",
        destino: gIdx("DESTINO / ÁREA") >= 0 ? toUpperSafe(gr[gIdx("DESTINO / ÁREA")]) : "",
        detalle: gIdx("ARTÍCULO / DETALLE") >= 0 ? toUpperSafe(gr[gIdx("ARTÍCULO / DETALLE")]) : "",
        cantidad: (gIdx("CANTIDAD") >= 0 ? String(gr[gIdx("CANTIDAD")]) : "") + (gIdx("UNIDAD") >= 0 && gr[gIdx("UNIDAD")] ? " " + gr[gIdx("UNIDAD")] : ""),
        lote: gIdx("LOTE / REFERENCIA") >= 0 ? toUpperSafe(gr[gIdx("LOTE / REFERENCIA")]) : "",
        responsable: gIdx("REGISTRADO POR") >= 0 ? toUpperSafe(gr[gIdx("REGISTRADO POR")]) : ""
      });
    }
  } else {
    movimientos = ultimosHojas.slice(-15).reverse();
  }

  var resumenRango = [];
  var unionRango = {};
  var rk1 = Object.keys(rangoMap);
  for (var ir1 = 0; ir1 < rk1.length; ir1++) unionRango[rk1[ir1]] = true;
  for (var ir2 = 0; ir2 < auKeys.length; ir2++) unionRango[auKeys[ir2]] = true;

  var todasRangoKeys = Object.keys(unionRango).sort();
  for (var ur = 0; ur < todasRangoKeys.length; ur++) {
    var kr = todasRangoKeys[ur];
    var pr = kr.split("||");
    var recR = rangoMap[kr] ? rangoMap[kr].recibido : 0;
    var envR = rangoMap[kr] ? rangoMap[kr].enviado : 0;
    var dispR = stockAreaUnitMap[kr] ? (stockAreaUnitMap[kr].entradas - stockAreaUnitMap[kr].salidas) : 0;
    if (recR > 0 || envR > 0 || dispR !== 0) {
      resumenRango.push({
        ubicacion: pr[0],
        unidad: pr[1] || "RESMAS",
        recibido: recR,
        enviado: envR,
        disponible: dispR
      });
    }
  }

  return {
    success: true,
    mes_actual: mesActual,
    filtro_desde: filtroDesde,
    filtro_hasta: filtroHasta,
    meses_disponibles: mesesOrdenados,
    unidades_disponibles: Object.keys(unidadesSet),
    stock_hojas: stockLista,
    stock_por_area: stockPorArea,
    consumo_mensual: consumoMensual,
    resumen_rango: resumenRango,
    ultimos_movimientos: movimientos,
    pendientes: obtenerPendientes(ss),
    actualizado: new Date().toISOString()
  };
}

function buscarMovimientosTrazabilidad(query) {
  var ss = getOrCreateSpreadsheet();
  if (!ss) return { success: false, error: "No se pudo abrir el Spreadsheet." };

  var q = toUpperSafe(query);
  var resultados = [];
  var sheetGlobal = ss.getSheetByName("TRAZABILIDAD GLOBAL");

  if (sheetGlobal && sheetGlobal.getLastRow() > 1) {
    var dataGlob = sheetGlobal.getDataRange().getValues();
    var hdrGlob = dataGlob[0].map(function (h) { return toUpperSafe(h); });
    var gIdx = function (name) { return hdrGlob.indexOf(name); };

    for (var g = dataGlob.length - 1; g >= 1; g--) {
      var gr = dataGlob[g];
      var textoFila = gr.map(function (c) { return toUpperSafe(c); }).join(" ");
      if (!q || textoFila.indexOf(q) !== -1) {
        resultados.push({
          id: gIdx("ID TRAZABILIDAD") >= 0 ? toUpperSafe(gr[gIdx("ID TRAZABILIDAD")]) : "",
          fecha: gIdx("FECHA/HORA REPORTE") >= 0 ? String(gr[gIdx("FECHA/HORA REPORTE")]).replace("T", " ") : "",
          modulo: gIdx("MÓDULO") >= 0 ? toUpperSafe(gr[gIdx("MÓDULO")]) : "",
          tipo_mov: gIdx("TIPO MOVIMIENTO / PRIORIDAD") >= 0 ? toUpperSafe(gr[gIdx("TIPO MOVIMIENTO / PRIORIDAD")]) : "",
          origen: gIdx("ORIGEN") >= 0 ? toUpperSafe(gr[gIdx("ORIGEN")]) : "",
          destino: gIdx("DESTINO / ÁREA") >= 0 ? toUpperSafe(gr[gIdx("DESTINO / ÁREA")]) : "",
          detalle: gIdx("ARTÍCULO / DETALLE") >= 0 ? toUpperSafe(gr[gIdx("ARTÍCULO / DETALLE")]) : "",
          cantidad: (gIdx("CANTIDAD") >= 0 ? String(gr[gIdx("CANTIDAD")]) : "") + (gIdx("UNIDAD") >= 0 && gr[gIdx("UNIDAD")] ? " " + gr[gIdx("UNIDAD")] : ""),
          lote: gIdx("LOTE / REFERENCIA") >= 0 ? toUpperSafe(gr[gIdx("LOTE / REFERENCIA")]) : "",
          responsable: gIdx("REGISTRADO POR") >= 0 ? toUpperSafe(gr[gIdx("REGISTRADO POR")]) : ""
        });
        if (resultados.length >= 40) break;
      }
    }
  }

  return { success: true, query: q, resultados: resultados };
}

function actualizarEstadoPendiente(data) {
  var ss = getOrCreateSpreadsheet();
  if (!ss) return { success: false, error: "No se pudo abrir el Spreadsheet." };

  var tipo = toUpperSafe(data.tipo_modulo);
  var idTarget = toUpperSafe(data.id_trazabilidad);
  var filaNum = toNumericSafe(data.fila, 0);
  var nuevoEstado = toUpperSafe(data.nuevo_estado || "RESUELTA / SOLUCIONADA");
  var solucion = toUpperSafe(data.solucion || "");
  var responsable = toUpperSafe(data.responsable || "SOPORTE");

  var configDestino = CONFIG_DESTINOS[tipo];
  if (!configDestino) return { success: false, error: "Módulo inválido para actualizar estado." };

  var sh = ss.getSheetByName(configDestino.sheetName);
  if (!sh || sh.getLastRow() <= 1) return { success: false, error: "Pestaña no encontrada o sin datos." };

  var dataRows = sh.getDataRange().getValues();
  var hdr = dataRows[0].map(function (h) { return toUpperSafe(h); });
  var iId = hdr.indexOf("ID TRAZABILIDAD");
  var iEst = hdr.indexOf(tipo === "INCIDENCIAS" ? "ESTADO" : "STATUS");
  var iSol = hdr.indexOf(tipo === "INCIDENCIAS" ? "ACCIÓN/SOLUCIÓN" : "NOTA / OBSERVACIÓN");
  var iDesc = hdr.indexOf("DESCRIPCIÓN");

  var targetRow = -1;
  if (idTarget && iId >= 0) {
    for (var r = 1; r < dataRows.length; r++) {
      if (toUpperSafe(dataRows[r][iId]) === idTarget) {
        targetRow = r + 1;
        break;
      }
    }
  }
  if (targetRow === -1 && filaNum >= 2 && filaNum <= dataRows.length) {
    targetRow = filaNum;
  }

  if (targetRow === -1) {
    return { success: false, error: "No se encontró el registro " + idTarget };
  }

  if (iEst >= 0) {
    sh.getRange(targetRow, iEst + 1).setValue(nuevoEstado);
  }
  if (solucion && iSol >= 0) {
    var prevSol = toUpperSafe(sh.getRange(targetRow, iSol + 1).getValue());
    var txtSol = prevSol ? (prevSol + " | " + solucion) : solucion;
    sh.getRange(targetRow, iSol + 1).setValue(txtSol);
  }

  // Actualizar también en TRAZABILIDAD GLOBAL si existe el ID
  if (idTarget) {
    var shGlob = ss.getSheetByName("TRAZABILIDAD GLOBAL");
    if (shGlob && shGlob.getLastRow() > 1) {
      var gData = shGlob.getDataRange().getValues();
      var gHdr = gData[0].map(function (h) { return toUpperSafe(h); });
      var giId = gHdr.indexOf("ID TRAZABILIDAD");
      var giEst = gHdr.indexOf("STATUS");
      if (giId >= 0 && giEst >= 0) {
        for (var gr = 1; gr < gData.length; gr++) {
          if (toUpperSafe(gData[gr][giId]) === idTarget) {
            shGlob.getRange(gr + 1, giEst + 1).setValue(nuevoEstado);
          }
        }
      }
    }
  }

  var descRef = iDesc >= 0 ? toUpperSafe(dataRows[targetRow - 1][iDesc]) : "";
  var icono = nuevoEstado.indexOf("PROCESO") !== -1 ? "🔄" : "✅";
  var msgUpdate =
    icono + " <b>[ACTUALIZACIÓN DE ESTADO - " + escapeHtml(configDestino.sheetName) + "]</b>\n" +
    "🔖 <b>ID:</b> <code>" + escapeHtml(idTarget || ("FILA-" + targetRow)) + "</code>\n" +
    "📊 <b>NUEVO ESTADO:</b> " + escapeHtml(nuevoEstado) + "\n" +
    "👤 <b>ACTUALIZADO POR:</b> " + escapeHtml(responsable) +
    (descRef ? "\n🔍 <b>CASO:</b> " + escapeHtml(descRef) : "") +
    (solucion ? "\n🔧 <b>SOLUCIÓN / NOTA:</b> " + escapeHtml(solucion) : "");

  sendTelegramMessage(msgUpdate, configDestino.chatId, configDestino.topicId);

  return { success: true, id_trazabilidad: idTarget, nuevo_estado: nuevoEstado };
}

function verificarAlertaStockBajo(data, configDestino) {
  try {
    var resumen = obtenerResumenTrazabilidad();
    if (!resumen.success || !resumen.stock_hojas) return false;

    var orig = toUpperSafe(data.hojas_origen);
    var tipoHoja = toUpperSafe(data.hojas_tipo);
    var unidad = toUpperSafe(data.hojas_unidad || "RESMAS");
    if (unidad.indexOf("RESMA") === -1) return false;

    for (var i = 0; i < resumen.stock_hojas.length; i++) {
      var s = resumen.stock_hojas[i];
      if (s.ubicacion === orig && s.tipo === tipoHoja && s.unidad === unidad) {
        if (s.disponible <= UMBRAL_STOCK_BAJO) {
          var nivel = s.disponible <= 0 ? "🔴 <b>SIN STOCK / NEGATIVO</b>" : "🟡 <b>STOCK BAJO</b>";
          var alertaMsg =
            "⚠️ <b>[ALERTA AUTOMÁTICA DE INVENTARIO DE HOJAS]</b>\n" +
            nivel + "\n" +
            "📍 <b>UBICACIÓN:</b> " + escapeHtml(orig) + "\n" +
            "📦 <b>FORMATO:</b> " + escapeHtml(tipoHoja) + "\n" +
            "🔢 <b>DISPONIBLE ACTUAL:</b> " + s.disponible + " " + escapeHtml(unidad) + "\n" +
            "💡 <i>Se recomienda reabastecer este galpón/área.</i>";
          sendTelegramMessage(alertaMsg, configDestino.chatId, configDestino.topicId);
          return true;
        }
        break;
      }
    }
  } catch (e) {
    Logger.log("Error verificando stock bajo: " + e.toString());
  }
  return false;
}

function enviarResumenProgramadoTelegram() {
  var resumen = obtenerResumenTrazabilidad();
  if (!resumen.success) return "Error obteniendo resumen";

  var stockLineas = [];
  var areas = resumen.stock_por_area || [];
  for (var i = 0; i < areas.length; i++) {
    var a = areas[i];
    if (a.unidad.indexOf("RESMA") !== -1) {
      var ic = a.disponible <= 0 ? "🔴" : (a.disponible <= UMBRAL_STOCK_BAJO ? "🟡" : "🟢");
      stockLineas.push(ic + " <b>" + escapeHtml(a.ubicacion) + ":</b> " + a.disponible + " RESMAS");
    }
  }

  var pendientes = resumen.pendientes || [];
  var incPend = pendientes.filter(function (p) { return p.tipo_modulo === "INCIDENCIAS"; }).length;
  var asigPend = pendientes.filter(function (p) { return p.tipo_modulo === "ASIGNACIONES"; }).length;

  var msg =
    "📊 <b>[RESUMEN OPERATIVO AUTOMÁTICO - EL BOTALÓN]</b>\n" +
    "📅 <b>MES:</b> " + escapeHtml(resumen.mes_actual) + "\n" +
    "──────────────────────────────\n" +
    "📄 <b>DISPONIBILIDAD DE HOJAS (RESMAS):</b>\n" +
    (stockLineas.length > 0 ? stockLineas.join("\n") : "SIN STOCK REGISTRADO AÚN.") + "\n" +
    "──────────────────────────────\n" +
    "⏳ <b>CASOS PENDIENTES:</b>\n" +
    "⚠️ Incidencias abiertas: <b>" + incPend + "</b>\n" +
    "📋 Asignaciones pendientes: <b>" + asigPend + "</b>";

  var destino = CONFIG_DESTINOS["REPORTE_SOPORTE"];
  return sendTelegramMessage(msg, destino.chatId, destino.topicId);
}

function instalarTriggerSemanalViernes() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "enviarResumenProgramadoTelegram") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger("enviarResumenProgramadoTelegram")
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.FRIDAY)
    .atHour(16)
    .create();
  Logger.log("✅ Trigger semanal configurado para enviar resumen cada viernes a las 4:00 PM.");
}

// =============================================================================
// 6. ENVIOS A TELEGRAM API
// =============================================================================

function sendTelegramMessage(texto, chatId, topicId) {
  var url = "https://api.telegram.org/bot" + BOT_TOKEN + "/sendMessage";

  var payload = {
    chat_id: chatId,
    text: texto,
    parse_mode: "HTML"
  };

  if (topicId && topicId > 0) {
    payload.message_thread_id = parseInt(topicId);
  }

  var options = {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  var response = UrlFetchApp.fetch(url, options);
  return response.getContentText();
}

function sendTelegramPhotos(imagenes, chatId, topicId, replyId) {
  var url = "https://api.telegram.org/bot" + BOT_TOKEN + "/sendPhoto";

  for (var i = 0; i < imagenes.length; i++) {
    try {
      var imgData = imagenes[i];
      if (!imgData || !imgData.base64) continue;

      var blob = Utilities.newBlob(
        Utilities.base64Decode(imgData.base64),
        imgData.mimeType || "image/jpeg",
        imgData.name || ("foto_" + (i + 1) + ".jpg")
      );

      var payload = {
        chat_id: chatId,
        photo: blob,
        reply_to_message_id: replyId
      };

      if (topicId && topicId > 0) {
        payload.message_thread_id = parseInt(topicId);
      }

      var options = {
        method: "post",
        payload: payload,
        muteHttpExceptions: true
      };

      UrlFetchApp.fetch(url, options);
    } catch (e) {
      Logger.log("Error al enviar foto " + i + ": " + e.toString());
    }
  }
}

// =============================================================================
// 7. RESPALDO DE FOTOS EN GOOGLE DRIVE
// =============================================================================

function guardarEnGoogleDrive(data, tipo) {
  if (!data || !data.imagenes || data.imagenes.length === 0) return "";

  var rootFolder;
  if (DRIVE_FOLDER_ID && DRIVE_FOLDER_ID.trim() !== "") {
    try {
      rootFolder = DriveApp.getFolderById(DRIVE_FOLDER_ID.trim());
    } catch (errDrive) {
      Logger.log("Carpeta no encontrada por ID: " + errDrive.toString());
    }
  }

  if (!rootFolder) {
    var nombreCarpetaRaiz = "REPORTES EL BOTALÓN";
    var parentFolders = DriveApp.getFoldersByName(nombreCarpetaRaiz);
    if (parentFolders.hasNext()) {
      rootFolder = parentFolders.next();
    } else {
      rootFolder = DriveApp.createFolder(nombreCarpetaRaiz);
    }
  }

  var fechaStr = (data.fecha || "").replace(/[^0-9]/g, "").slice(0, 8);
  var folderName = tipo + " - " + (data.responsable || "REPORTE") + " (" + (fechaStr || "HOY") + ")";

  var subFolder = rootFolder.createFolder(folderName);

  for (var i = 0; i < data.imagenes.length; i++) {
    try {
      var imgObj = data.imagenes[i];
      if (!imgObj || !imgObj.base64) continue;
      var blob = Utilities.newBlob(
        Utilities.base64Decode(imgObj.base64),
        imgObj.mimeType || "image/jpeg",
        imgObj.name || ("evidencia_" + (i + 1) + ".jpg")
      );
      subFolder.createFile(blob);
    } catch (errFoto) {
      Logger.log("Error guardando foto " + i + ": " + errFoto.toString());
    }
  }

  return subFolder.getUrl();
}

// =============================================================================
// 8. FUNCIÓN DE PRUEBA DIRECTA
// =============================================================================

function probarReporteHojas() {
  var testData = {
    id_trazabilidad: generarIdTrazabilidad("CONTROL_HOJAS"),
    tipo_reporte: "CONTROL_HOJAS",
    fecha: "2026-12-01T14:30",
    responsable: "JESUS PICHARDO",
    sede: "ARAURE",
    hojas_movimiento: "INGRESO / CARGAMENTO",
    hojas_origen: "PROVEEDOR / COMPRA",
    hojas_area: "GALPÓN 6",
    hojas_tipo: "HOJA BLANCA CARTA",
    hojas_unidad: "RESMAS",
    hojas_cantidad: "50",
    hojas_lote: "LOTE-PRUEBA-01",
    hojas_nota: "INGRESO DE CARGAMENTO DE 50 RESMAS AL GALPÓN 6"
  };

  var configDestino = CONFIG_DESTINOS["CONTROL_HOJAS"];
  registrarEnGoogleSheet(testData, "CONTROL_HOJAS", configDestino.sheetName);
  registrarEnTrazabilidadGlobal(testData, "CONTROL_HOJAS", configDestino.sheetName);
  var msg = buildMessage(testData, "CONTROL_HOJAS");
  var res = sendTelegramMessage(msg, configDestino.chatId, configDestino.topicId);
  Logger.log("Resultado Telegram: " + res);
}

// =============================================================================
// 9. FUNCIÓN AUTOMÁTICA PARA CREAR TODAS LAS PESTAÑAS Y DASHBOARD DE UN SOLO CLIC
// =============================================================================

function columnIndexToLetter(colIndex) {
  var letter = "";
  var temp = colIndex;
  while (temp > 0) {
    var rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

function crearPestanaStockHojas(ss) {
  var sheetHojas = ss.getSheetByName("CONTROL HOJAS");
  if (!sheetHojas || sheetHojas.getLastColumn() === 0) return;

  var hdrs = sheetHojas.getRange(1, 1, 1, sheetHojas.getLastColumn()).getValues()[0].map(function (h) {
    return toUpperSafe(h);
  });

  var colCant = columnIndexToLetter(hdrs.indexOf("CANTIDAD") + 1);
  var colDest = columnIndexToLetter(hdrs.indexOf("GALPÓN / DESTINO") + 1);
  var colOrig = columnIndexToLetter(hdrs.indexOf("ORIGEN") + 1);
  var colTipo = columnIndexToLetter(hdrs.indexOf("TIPO DE HOJA") + 1);
  var colUnid = columnIndexToLetter(hdrs.indexOf("UNIDAD") + 1);

  if (!colCant || !colDest || !colOrig || !colTipo || !colUnid) return;

  var sheetStock = ss.getSheetByName("STOCK HOJAS");
  if (!sheetStock) {
    sheetStock = ss.insertSheet("STOCK HOJAS", 1);
  } else {
    sheetStock.clear();
  }

  var stockHeaders = [
    "UBICACIÓN / GALPÓN",
    "TIPO DE HOJA",
    "UNIDAD",
    "ENTRADAS (RECIBIDAS)",
    "SALIDAS / ENTREGAS A ÁREAS",
    "STOCK ACTUAL DISPONIBLE",
    "ESTADO"
  ];
  sheetStock.appendRow(stockHeaders);

  var headerRange = sheetStock.getRange(1, 1, 1, stockHeaders.length);
  headerRange.setBackground("#1e3a8a");
  headerRange.setFontColor("#ffffff");
  headerRange.setFontWeight("bold");
  headerRange.setHorizontalAlignment("center");
  sheetStock.setFrozenRows(1);

  var ubicaciones = getUbicacionesOficiales();

  var tiposHoja = [
    "HOJA BLANCA CARTA",
    "HOJA BLANCA OFICIO",
    "FORMATO DE FACTURA",
    "FORMATO DE DESPACHO",
    "HOJAS MEMBRETADAS"
  ];

  var rows = [];
  var filaNum = 2;
  for (var u = 0; u < ubicaciones.length; u++) {
    for (var t = 0; t < tiposHoja.length; t++) {
      var fEntradas = "=SUMIFS('CONTROL HOJAS'!" + colCant + "2:" + colCant + ", 'CONTROL HOJAS'!" + colDest + "2:" + colDest + ", A" + filaNum + ", 'CONTROL HOJAS'!" + colTipo + "2:" + colTipo + ", B" + filaNum + ", 'CONTROL HOJAS'!" + colUnid + "2:" + colUnid + ", C" + filaNum + ")";
      var fSalidas = "=SUMIFS('CONTROL HOJAS'!" + colCant + "2:" + colCant + ", 'CONTROL HOJAS'!" + colOrig + "2:" + colOrig + ", A" + filaNum + ", 'CONTROL HOJAS'!" + colTipo + "2:" + colTipo + ", B" + filaNum + ", 'CONTROL HOJAS'!" + colUnid + "2:" + colUnid + ", C" + filaNum + ")";
      var fActual = "=D" + filaNum + "-E" + filaNum;
      var fEstado = "=IF(F" + filaNum + "<0,\"⚠️ REVISAR\",IF(F" + filaNum + "=0,\"SIN STOCK\",IF(F" + filaNum + "<=5,\"🟡 STOCK BAJO\",\"🟢 DISPONIBLE\")))";

      rows.push([ubicaciones[u], tiposHoja[t], "RESMAS", fEntradas, fSalidas, fActual, fEstado]);
      filaNum++;
    }
  }

  if (rows.length > 0) {
    sheetStock.getRange(2, 1, rows.length, stockHeaders.length).setValues(rows);
    sheetStock.getRange(2, 4, rows.length, 3).setHorizontalAlignment("center").setNumberFormat("0");
    sheetStock.getRange(2, 6, rows.length, 1).setFontWeight("bold");
    sheetStock.getRange(2, 7, rows.length, 1).setHorizontalAlignment("center");
  }

  sheetStock.setColumnWidth(1, 180);
  sheetStock.setColumnWidth(2, 200);
  sheetStock.setColumnWidth(3, 95);
  sheetStock.setColumnWidth(4, 175);
  sheetStock.setColumnWidth(5, 225);
  sheetStock.setColumnWidth(6, 195);
  sheetStock.setColumnWidth(7, 150);
}

function construirDashboardSheet(ss) {
  var sheetHojas = ss.getSheetByName("CONTROL HOJAS");
  var colMarca = "A", colDest = "E", colUnid = "G", colCant = "H", colOrig = "M";
  if (sheetHojas && sheetHojas.getLastColumn() > 0) {
    var hdrs = sheetHojas.getRange(1, 1, 1, sheetHojas.getLastColumn()).getValues()[0].map(function (h) {
      return toUpperSafe(h);
    });
    if (hdrs.indexOf("MARCA TEMPORAL") >= 0) colMarca = columnIndexToLetter(hdrs.indexOf("MARCA TEMPORAL") + 1);
    if (hdrs.indexOf("GALPÓN / DESTINO") >= 0) colDest = columnIndexToLetter(hdrs.indexOf("GALPÓN / DESTINO") + 1);
    if (hdrs.indexOf("UNIDAD") >= 0) colUnid = columnIndexToLetter(hdrs.indexOf("UNIDAD") + 1);
    if (hdrs.indexOf("CANTIDAD") >= 0) colCant = columnIndexToLetter(hdrs.indexOf("CANTIDAD") + 1);
    if (hdrs.indexOf("ORIGEN") >= 0) colOrig = columnIndexToLetter(hdrs.indexOf("ORIGEN") + 1);
  }

  var sheetDash = ss.getSheetByName("DASHBOARD");
  if (!sheetDash) {
    sheetDash = ss.insertSheet("DASHBOARD", 0);
  } else {
    var existingCharts = sheetDash.getCharts();
    for (var c = 0; c < existingCharts.length; c++) {
      sheetDash.removeChart(existingCharts[c]);
    }
    sheetDash.clear();
  }

  sheetDash.getRange("A1:Q1").merge().setValue("🌾 DASHBOARD DE CONSUMO MENSUAL Y DISPONIBILIDAD DE HOJAS - EL BOTALÓN")
    .setBackground("#111827").setFontColor("#ffffff").setFontWeight("bold").setFontSize(13).setHorizontalAlignment("center");

  // Selector de Año y KPIs rápidos
  sheetDash.getRange("A3").setValue("📅 AÑO DE CONSULTA:").setFontWeight("bold").setBackground("#f1f5f9");
  sheetDash.getRange("B3").setFormula("=YEAR(TODAY())").setFontWeight("bold").setHorizontalAlignment("center").setBackground("#dbeafe").setFontColor("#1e3a8a");

  sheetDash.getRange("D3:E3").merge().setValue("📦 DISPONIBLE TOTAL (RESMAS):").setFontWeight("bold").setBackground("#ecfdf5").setFontColor("#065f46");
  sheetDash.getRange("F3").setFormula("=P28").setFontWeight("bold").setHorizontalAlignment("center").setBackground("#dcfce7").setFontColor("#166534");

  sheetDash.getRange("H3:J3").merge().setValue("📄 ENTREGADO EN EL AÑO (RESMAS):").setFontWeight("bold").setBackground("#eff6ff").setFontColor("#1e40af");
  sheetDash.getRange("K3").setFormula("=N28").setFontWeight("bold").setHorizontalAlignment("center").setBackground("#dbeafe").setFontColor("#1e3a8a");

  sheetDash.getRange("M3:O3").merge().setValue("🔄 MOVIMIENTOS HOJAS:").setFontWeight("bold").setBackground("#f8fafc");
  sheetDash.getRange("P3").setFormula("=COUNTA('CONTROL HOJAS'!A2:A)").setFontWeight("bold").setHorizontalAlignment("center").setBackground("#e2e8f0");

  // Tabla Mensual por Área + Stock Disponible
  sheetDash.getRange("A5:Q5").merge().setValue("📊 CONSUMO / ENTREGAS MENSUALES POR ÁREA (RESMAS) Y DISPONIBILIDAD ACTUAL")
    .setBackground("#1a56db").setFontColor("#ffffff").setFontWeight("bold").setHorizontalAlignment("center");

  var headersMensual = [
    "ÁREA / GALPÓN", "ENE", "FEB", "MAR", "ABR", "MAY", "JUN",
    "JUL", "AGO", "SEP", "OCT", "NOV", "DIC",
    "TOTAL AÑO", "SALIDAS A OTRAS ÁREAS", "DISPONIBLE ACTUAL", "ESTADO"
  ];
  sheetDash.getRange(6, 1, 1, headersMensual.length).setValues([headersMensual])
    .setBackground("#1e293b").setFontColor("#ffffff").setFontWeight("bold").setHorizontalAlignment("center");

  var ubicaciones = getUbicacionesOficiales();

  var tablaRows = [];
  for (var u = 0; u < ubicaciones.length; u++) {
    var rNum = 7 + u;
    var fila = [ubicaciones[u]];
    for (var m = 1; m <= 12; m++) {
      var fMes = "=SUMIFS('CONTROL HOJAS'!$" + colCant + "$2:$" + colCant +
        ", 'CONTROL HOJAS'!$" + colDest + "$2:$" + colDest + ", $A" + rNum +
        ", 'CONTROL HOJAS'!$" + colUnid + "$2:$" + colUnid + ", \"RESMAS\"" +
        ", 'CONTROL HOJAS'!$" + colMarca + "$2:$" + colMarca + ", \">=\"&DATE($B$3," + m + ",1)" +
        ", 'CONTROL HOJAS'!$" + colMarca + "$2:$" + colMarca + ", \"<\"&EDATE(DATE($B$3," + m + ",1),1))";
      fila.push(fMes);
    }
    fila.push("=SUM(B" + rNum + ":M" + rNum + ")");
    var fSalidas = "=SUMIFS('CONTROL HOJAS'!$" + colCant + "$2:$" + colCant +
      ", 'CONTROL HOJAS'!$" + colOrig + "$2:$" + colOrig + ", $A" + rNum +
      ", 'CONTROL HOJAS'!$" + colUnid + "$2:$" + colUnid + ", \"RESMAS\"" +
      ", 'CONTROL HOJAS'!$" + colMarca + "$2:$" + colMarca + ", \">=\"&DATE($B$3,1,1)" +
      ", 'CONTROL HOJAS'!$" + colMarca + "$2:$" + colMarca + ", \"<\"&DATE($B$3+1,1,1))";
    fila.push(fSalidas);
    fila.push("=SUMIFS('STOCK HOJAS'!$F$2:$F, 'STOCK HOJAS'!$A$2:$A, $A" + rNum + ")");
    fila.push("=IF(P" + rNum + "<0,\"⚠️ REVISAR\",IF(P" + rNum + "=0,\"SIN STOCK\",IF(P" + rNum + "<=5,\"🟡 BAJO\",\"🟢 DISPONIBLE\")))");
    tablaRows.push(fila);
  }

  sheetDash.getRange(7, 1, tablaRows.length, headersMensual.length).setValues(tablaRows);
  sheetDash.getRange(7, 2, tablaRows.length, 15).setHorizontalAlignment("center").setNumberFormat("0");
  sheetDash.getRange(7, 14, tablaRows.length, 1).setFontWeight("bold").setBackground("#eff6ff");
  sheetDash.getRange(7, 16, tablaRows.length, 1).setFontWeight("bold").setBackground("#dcfce7");
  sheetDash.getRange(7, 17, tablaRows.length, 1).setHorizontalAlignment("center");

  // Fila Total General (Fila 28)
  var totalRowNum = 7 + ubicaciones.length;
  var totalRow = ["TOTAL GENERAL"];
  for (var col = 2; col <= 16; col++) {
    var colLet = columnIndexToLetter(col);
    totalRow.push("=SUM(" + colLet + "7:" + colLet + (totalRowNum - 1) + ")");
  }
  totalRow.push("");
  sheetDash.getRange(totalRowNum, 1, 1, headersMensual.length).setValues([totalRow])
    .setBackground("#e2e8f0").setFontWeight("bold").setHorizontalAlignment("center").setNumberFormat("0");
  sheetDash.getRange(totalRowNum, 1).setHorizontalAlignment("left");

  // Resumen Operativo General (Col A-B desde fila 30)
  var rOp = totalRowNum + 2;
  sheetDash.getRange("A" + rOp + ":B" + rOp).merge().setValue("⚠️ INCIDENCIAS Y AVERÍAS").setBackground("#dc2626").setFontColor("#ffffff").setFontWeight("bold");
  sheetDash.getRange("A" + (rOp + 1)).setValue("INCIDENCIAS PENDIENTES / ABIERTAS:");
  sheetDash.getRange("B" + (rOp + 1)).setFormula("=COUNTIF('INCIDENCIAS'!H2:H, \"*PENDIENTE*\")+COUNTIF('INCIDENCIAS'!H2:H, \"*ABIERTA*\")");
  sheetDash.getRange("A" + (rOp + 2)).setValue("TOTAL INCIDENCIAS REGISTRADAS:");
  sheetDash.getRange("B" + (rOp + 2)).setFormula("=COUNTA('INCIDENCIAS'!A2:A)");

  sheetDash.getRange("A" + (rOp + 4) + ":B" + (rOp + 4)).merge().setValue("📋 ASIGNACIONES Y OPERACIONES").setBackground("#d97706").setFontColor("#ffffff").setFontWeight("bold");
  sheetDash.getRange("A" + (rOp + 5)).setValue("ASIGNACIONES PENDIENTES:");
  sheetDash.getRange("B" + (rOp + 5)).setFormula("=COUNTIF('ASIGNACIONES'!G2:G, \"*PENDIENTE*\")");
  sheetDash.getRange("A" + (rOp + 6)).setValue("TOTAL TRASLADOS Y ENVÍOS:");
  sheetDash.getRange("B" + (rOp + 6)).setFormula("=COUNTA('TRASLADOS Y ENVÍOS'!A2:A)");
  sheetDash.getRange("A" + (rOp + 7)).setValue("TOTAL JORNADAS SOPORTE:");
  sheetDash.getRange("B" + (rOp + 7)).setFormula("=COUNTA('SOPORTE DIARIO'!A2:A)");
  sheetDash.getRange("A" + (rOp + 8)).setValue("TOTAL EVENTOS TRAZADOS:");
  sheetDash.getRange("B" + (rOp + 8)).setFormula("=COUNTA('TRAZABILIDAD GLOBAL'!A2:A)");
  sheetDash.getRange("B" + (rOp + 1) + ":B" + (rOp + 8)).setFontWeight("bold").setHorizontalAlignment("center");

  // Gráfico de Barras: Consumo Anual vs Disponible Actual por Galpón
  try {
    var chart = sheetDash.newChart()
      .setChartType(Charts.ChartType.COLUMN)
      .addRange(sheetDash.getRange("A6:A" + (totalRowNum - 1)))
      .addRange(sheetDash.getRange("N6:N" + (totalRowNum - 1)))
      .addRange(sheetDash.getRange("P6:P" + (totalRowNum - 1)))
      .setOption("title", "CONSUMO ANUAL VS STOCK DISPONIBLE POR ÁREA (RESMAS)")
      .setOption("legend", { position: "top" })
      .setPosition(rOp, 4, 0, 0)
      .setOption("width", 760)
      .setOption("height", 320)
      .build();
    sheetDash.insertChart(chart);
  } catch (eChart) {
    Logger.log("Aviso al crear gráfico: " + eChart.toString());
  }

  sheetDash.setColumnWidth(1, 210);
  for (var mc = 2; mc <= 13; mc++) {
    sheetDash.setColumnWidth(mc, 58);
  }
  sheetDash.setColumnWidth(14, 105);
  sheetDash.setColumnWidth(15, 165);
  sheetDash.setColumnWidth(16, 145);
  sheetDash.setColumnWidth(17, 130);
}

function crearEstructuraCompletaDeGoogleSheets() {
  var ss = getOrCreateSpreadsheet();
  if (!ss) {
    Logger.log("❌ ERROR: NO SE PUDO ABRIR LA HOJA DE GOOGLE SHEETS.");
    return;
  }

  var esquemas = getEsquemasModulos();
  for (var i = 0; i < esquemas.length; i++) {
    var item = esquemas[i];
    asegurarEncabezadosPestana(ss, item.nombre, item.headers, item.color);
  }

  // Crear / actualizar pestaña de Stock en Vivo para Hojas
  crearPestanaStockHojas(ss);

  // Crear / actualizar Dashboard Mensual y de Disponibilidad
  construirDashboardSheet(ss);

  Logger.log("✅ TODAS LAS PESTAÑAS, STOCK HOJAS, TRAZABILIDAD GLOBAL Y DASHBOARD HAN SIDO CREADOS CON ÉXITO: " + ss.getUrl());
}

/**
 * Limpia la base de datos de CONTROL HOJAS (y sus registros en TRAZABILIDAD GLOBAL)
 * y carga el inventario inicial de hoy (2026-12-29) con las 60 resmas en ALMACÉN GALPÓN 6
 * y las entregas realizadas hacia las demás áreas.
 */
function reiniciarYCargarHojasHoy() {
  var ss = getOrCreateSpreadsheet();
  if (!ss) {
    return { success: false, error: "No se pudo abrir el Spreadsheet." };
  }

  // Asegurar pestañas y encabezados actualizados
  var esquemaHojas = getEsquemaPorTipo("CONTROL_HOJAS");
  var shHojas = asegurarEncabezadosPestana(ss, esquemaHojas.nombre, esquemaHojas.headers, esquemaHojas.color);
  if (shHojas.getLastRow() > 1) {
    shHojas.deleteRows(2, shHojas.getLastRow() - 1);
  }

  // Limpiar solo las filas de CONTROL HOJAS en TRAZABILIDAD GLOBAL
  var esquemaGlobal = getEsquemaPorTipo("TRAZABILIDAD_GLOBAL");
  var shGlobal = asegurarEncabezadosPestana(ss, esquemaGlobal.nombre, esquemaGlobal.headers, esquemaGlobal.color);
  if (shGlobal.getLastRow() > 1) {
    var gData = shGlobal.getDataRange().getValues();
    var gHdr = gData[0].map(function (h) { return toUpperSafe(h); });
    var iMod = gHdr.indexOf("MÓDULO");
    if (iMod >= 0) {
      for (var r = gData.length - 1; r >= 1; r--) {
        if (toUpperSafe(gData[r][iMod]) === "CONTROL HOJAS") {
          shGlobal.deleteRow(r + 1);
        }
      }
    }
  }

  var tz = Session.getScriptTimeZone() || "America/Caracas";
  var fechaHoy = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd'T'HH:mm");

  var movimientosIniciales = [
    { origen: "INGRESO INICIAL", destino: "ALMACÉN GALPÓN 6", cantidad: 60, nota: "ENTREGA INICIAL DE 60 RESMAS DE PÁGINAS BLANCAS" },
    { origen: "ALMACÉN GALPÓN 6", destino: "GALPÓN 12", cantidad: 1, nota: "ENTREGA DESDE ALMACÉN GALPÓN 6" },
    { origen: "ALMACÉN GALPÓN 6", destino: "GALPÓN 6 PCL", cantidad: 1, nota: "ENTREGA DESDE ALMACÉN GALPÓN 6" },
    { origen: "ALMACÉN GALPÓN 6", destino: "COMPRAS", cantidad: 1, nota: "ENTREGA DESDE ALMACÉN GALPÓN 6" },
    { origen: "ALMACÉN GALPÓN 6", destino: "DESPACHO", cantidad: 2, nota: "ENTREGA DESDE ALMACÉN GALPÓN 6" },
    { origen: "ALMACÉN GALPÓN 6", destino: "ALMACÉN GALPÓN 5", cantidad: 4, nota: "ENTREGA DESDE ALMACÉN GALPÓN 6" }
  ];

  for (var i = 0; i < movimientosIniciales.length; i++) {
    var mov = movimientosIniciales[i];
    var registro = {
      id_trazabilidad: generarIdTrazabilidad("CONTROL_HOJAS"),
      tipo_reporte: "CONTROL_HOJAS",
      fecha: fechaHoy,
      responsable: "JESUS PICHARDO",
      sede: "ARAURE",
      hojas_movimiento: mov.origen === "INGRESO INICIAL" ? "INGRESO / RECEPCIÓN" : "TRASLADO / ENTREGA",
      hojas_origen: mov.origen,
      hojas_area: mov.destino,
      hojas_tipo: "HOJA BLANCA CARTA",
      hojas_unidad: "RESMAS",
      hojas_cantidad: mov.cantidad,
      hojas_lote: "CARG-2026-12-29",
      hojas_nota: mov.nota,
      drive_url: ""
    };
    registrarEnGoogleSheet(registro, "CONTROL_HOJAS", "CONTROL HOJAS");
    registrarEnTrazabilidadGlobal(registro, "CONTROL_HOJAS", "CONTROL HOJAS");
  }

  crearPestanaStockHojas(ss);
  construirDashboardSheet(ss);

  Logger.log("✅ Base de hojas limpiada y 6 movimientos iniciales registrados. Quedan 51 resmas en ALMACÉN GALPÓN 6.");
  return {
    success: true,
    mensaje: "Base de hojas limpiada y registros de hoy cargados (60 recibidas en ALMACÉN GALPÓN 6, 9 entregadas, 51 disponibles)."
  };
}
