# PROGRESO — mejora autónoma de opencode-free-router (copia de desarrollo)

Copia de trabajo: `/mnt/d/Proyectos/Programas/free-router-dev.iRSGkH`
Instalación estable (NO se modifica): `/mnt/d/Proyectos/Programas/opencode-free-router-runtime`
Opencode del host: v2.4.2. Plugin SDK instalado para tipos: `@opencode/plugin` 2.0.32.

> Este archivo se actualiza continuamente. Otro modelo puede retomar el trabajo desde aquí.
> Estado de cada etapa: `[ ]` pendiente, `[~]` en curso, `[x]` completada y verificada.

## 1. Plan de trabajo

| # | Etapa | Contenido | Estado |
|---|---|---|---|
| 0 | Investigación | Leer código, pruebas y docs; comprender diferencias con el fork original; investigar SDK/API de OpenCode 2.4.2; ejecutar pruebas de referencia | `[x]` |
| 1 | Administración de tokens | Ventana real (`limit.input`/`limit.context`), estimación de contexto acumulado, límites aprendidos de errores del proveedor, no reintentar modelos que no caben | `[ ]` |
| 2 | Compactación inteligente | Usar compactación nativa (`session.compact`), compactar antes de cambiar a un modelo con ventana pequeña, no compactar de más, portabilidad entre proveedores | `[ ]` |
| 3 | Orquestación multiagente | Asignar modelos a subagentes nativos, repartir cuota entre proveedores, limitar recursion/profundidad, agente principal integra | `[ ]` |
| 4 | Adaptive mejorado | Clasificación con contexto previo, especialidad, selección por calidad/velocidad/fiabilidad/ventana/disponibilidad, histéresis (no cambiar de modelo sin motivo) | `[ ]` |
| 5 | Estadísticas | Separar inferencia de herramientas, estadísticas por dificultad/especialidad, distinguir cuota/error/fallo, rotación de archivos, sin contenido privado | `[ ]` |
| 6 | Recuperación y estabilidad | Mantener failover HTTP/stream validado, cubrir subagentes y herramientas, continuación automática, sin bucles ni reintentos excesivos, nunca elegir modelo suspendido si hay alternativa | `[ ]` |
| 7 | Privacidad y seguridad | Restricciones de proveedores por proyecto, allowlist de proveedores para código privado, nunca modelos de pago, sin credenciales | `[ ]` |
| 8 | Entrega | PROGRESO.md, INFORME_FINAL.md, CHANGELOG, README, plan de instalación/restauración | `[ ]` |

## 2. Tareas completadas

### Etapa 0 — Investigación (completada)

- Código leído: `src/lib.mts` (621), `src/plugin/index.ts` (633), `src/rank.mts` (280),
  `src/adaptive.mts` (54), `src/scoring.mts` (73), `src/performance.mts` (70), pruebas
  (`test/*.test.ts`, 81 pruebas), `scripts/install.sh`, `templates/*`, `bin/opencode-free`.
- Diferencias ya implementadas por el fork respecto al original (diff contra
  `/mnt/d/Proyectos/Programas/opencode-free-router`, repo con git del fork estable):
  1. Modos virtuales extra: `free/quality`, `free/efficient`, `free/adaptive` además de
     `free/auto` y `free/nix` (`isVirtual`, `virtualMode`, `routeMode`, metadata `mode`).
  2. `src/adaptive.mts`: clasificación de dificultad/especialidad por texto del prompt.
  3. `src/scoring.mts`: `dynamicScore` (calidad/velocidad/fiabilidad + histéresis sticky).
  4. `src/performance.mts`: `performance.jsonl` con outcomes y duraciones.
  5. `failureKind`/`classifyFailure` endurecidos: auth (401/403/`invalid api key`),
     suscripción requerida → `unavailable`, "free usage limit reached" → cuota de proveedor
     (scope provider), "high demand/overloaded/timeouts de stream/stream ended without
     finish_reason" → server con failover inmediato, "request too large … tokens" y
     "expected output tokens exceed" → rate con failover inmediato.
  6. `choose`: con todos los modelos enfriando, falla cerrado (no selecciona) en lugar de
     usar el que se libera antes.
  7. `onPrompt`: sin modelo elegible devuelve la sesión a `free/<modo>` cuando la sesión
     estaba en un modelo real (no en el virtual), y registra ERROR.
  8. `score`: penalización por cobertura de fuentes (leaderboards incompletos).
  9. `rank.mts`: `--catalog-stdin` (catálogo pasado por el plugin), `FREE_ROUTER_SERVER`,
     rechazo de catálogo vacío.
  10. `lib.mts`: `mergeState` poda sesiones > 30 días y cooldowns vencidos.
- API real de OpenCode 2.4.2 verificada en los tipos instalados y en la documentación
  (`opencode.ai/docs/build/plugins/server`, `/docs/compaction`, `/docs/agents`, `/docs/config`):
  - Hooks de sesión disponibles: `prompt`, `context`, `compaction`, `generate`, `title`,
    `experimental.model.resolve`, `model.request`, `http.request`, `http.response`,
    `experimental.ws.*`, `retry`, `fork`.
  - `ctx.session.context({sessionID})` → mensajes con `tokens` reales (`input`, `output`,
    `cache.read/write`): datos reales de uso por sesión.
  - `ctx.session.stats({from,to})` → usage real por modelo (tokens, coste, pasos): datos
    reales de consumo para cuotas diarias.
  - `ctx.session.compact({sessionID})` → compactación nativa (se admite en el siguiente
    límite de paso); `ctx.session.get/switchModel/update/create/remove/interrupt/wait`.
  - Modelos: `limit: {context, input?, output}`; la ventana útil de un modelo es
    `min(limit.input, limit.context)` (documentación de compactación).
  - Compactación: `compaction: {auto, keep.tokens, buffer}`; `native` (checkpoint cifrado)
    **no es portable entre proveedores** → para failover libre conviene `summary`.
  - Subagentes: sesiones hijas en background; heredan el modelo del salón si no tienen uno
    propio; `experimental.subagent_depth` = 1 por defecto (sin recursión).
  - `ctx.agent.transform` + `ctx.agent.reload()` permiten ajustar modelos de agentes.
- Referencia de pruebas: `node --test test/*.test.ts` → **81 pruebas, 0 fallos**.
- Hallazgo: `scripts/install.sh` copia sólo `src/plugin/index.ts`, `src/lib.mts` y
  `src/rank.mts`: los módulos nuevos del fork (`adaptive.mts`, `scoring.mts`,
  `performance.mts`) no se instalan → una instalación nueva no carga el plugin. A corregir.
- Hallazgo: `templates/free.jsonc` sólo declara `auto` y `nix`; la instalación estable sí
  tiene `quality`, `efficient`, `adaptive`. A corregir en la plantilla.

## 3. Tareas pendientes

Ver tabla del plan (etapas 1-8). Detalle de decisiones por etapa más abajo.

## 4. Decisiones técnicas

| Decisión | Motivo |
|---|---|
| Trabajar sobre la copia `free-router-dev.iRSGkH`, nunca sobre `opencode-free-router-runtime` | Es el router que sirve esta sesión |
| Sin git en la copia: se versionará localmente (`git init` + commit por etapa) para poder restaurar | No hay VCS en la copia de desarrollo |
| Compactación: usar la nativa de OpenCode (`ctx.session.compact`) en lugar de una propia | Evita consumir cuota con resúmenes propios y es la capacidad nativa |
| Política con todos los modelos enfriando: fallar cerrado (configurable) | Evita mandar el contexto a un modelo suspendido |
| Proveedores simulados HTTP para pruebas de cuotas/stream/tokens | No consumir cuOTA real |

## 5. Archivos modificados

(_se rellena por etapa_)

## 6. Resultados de pruebas

(_se rellena por etapa_)

## 7. Problemas encontrados

(_se rellena por etapa_)

## 8. Limitaciones conocidas

(_se rellena por etapa_)