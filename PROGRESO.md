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
| 1 | Administración de tokens | Ventana real (`limit.input`/`limit.context`), estimación de contexto acumulado, límites aprendidos de errores del proveedor, no reintentar modelos que no caben | `[x]` |
| 2 | Compactación inteligente | Usar compactación nativa (`session.compact`), compactar antes de cambiar a un modelo con ventana pequeña, no compactar de más, portabilidad entre proveedores | `[x]` |
| 3 | Orquestación multiagente | Asignar modelos a subagentes nativos, repartir cuota entre proveedores, limitar recursion/profundidad, agente principal integra | `[x]` |
| 4 | Adaptive mejorado | Clasificación con contexto previo, especialidad, selección por calidad/velocidad/fiabilidad/ventana/disponibilidad, histéresis (no cambiar de modelo sin motivo) | `[x]` |
| 5 | Estadísticas | Separar inferencia de herramientas, estadísticas por dificultad/especialidad, distinguir cuota/error/fallo, rotación de archivos, sin contenido privado | `[x]` |
| 6 | Recuperación y estabilidad | Mantener failover HTTP/stream validado, cubrir subagentes y herramientas, continuación automática, sin bucles ni reintentos excesivos, nunca elegir modelo suspendido si hay alternativa | `[x]` |
| 7 | Privacidad y seguridad | Restricciones de proveedores por proyecto, allowlist de proveedores para código privado, nunca modelos de pago, sin credenciales | `[x]` |
| 8 | Entrega | PROGRESO.md, INFORME_FINAL.md, CHANGELOG, README, plan de instalación/restauración | `[x]` |
| 9 | Bucle de herramientas | Detectar repetición sin progreso con hashes locales, avisar al modelo, cambiar de modelo con presupuesto, sin ciclos de recuperación | `[x]` |
| 10 | Autonomía y segundo plano | No bloquear hooks, trabajo largo en background sin duplicados, guía permanente para el agente (`background: true`, no sondear) | `[x]` |
| 11 | Tiempo de inferencia | Medir hasta el final de la generación (no las cabeceras), atribuir reintentos, subagentes y paralelos | `[x]` |
| 12 | Cuota del proveedor | Cabeceras `x-ratelimit-*` reales, retención hasta el reset que el proveedor declara, silencio ≠ cero | `[x]` |
| 13 | Selección por especialidad | Re-ponderar los tableros del ranking según el trabajo; tablero ausente ≠ cero | `[x]` |
| 14 | Subagentes por conversación | Reparto dinámico entre los hermanos en marcha de cada conversación | `[x]` |
| 15 | Privacidad auxiliar | El título de un proyecto privado no sale del equipo | `[x]` |
| 16 | Pruebas e2e e instalación | `e2e-timing.sh`, `e2e-quota.sh`, `e2e-install.sh` (instalación temporal + restauración verificada) | `[x]` |
| 17 | Estabilización | e2e de límites determinista, fail-safe de `onTooLarge`, hooks sin esperas opcionales, antibucles activo en Adaptive, compactación privada, e2e de bucles | `[x]` |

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

## 3. Segunda etapa (autonomía, eficiencia y validación)

Estado: `[~]` en curso. Prioridades 1 (bucle), 2 (autonomía/segundo plano) y 3 (estadísticas)
**completadas y verificadas**. Prioridad 4 en curso. Hallazgos verificados experimentalmente antes
de tocar código (nunca tomados de la documentación).

### 3.1 Verificado sobre opencode 2.4.2 real (sondeo de la sesión anterior)

| # | Comprobación | Resultado | Evidencia |
|---|---|---|---|
| V1 | ¿Existe `ctx.session.background` en el contexto de plugin 2.4.2? | **NO** | sondeo en vivo: `session keys: command,compact,context,create,generate,get,hook,instructions,interrupt,list,move,prompt,remove,switchAgent,switchModel,synthetic,update,wait`; coincide con `SessionDomain = Pick<SessionApi, …>` de `@opencode/plugin` 2.0.32 |
| V2 | ¿Existe `ctx.session.stats`? | **NO** | el mismo sondeo. La información previa del proyecto («`ctx.session.stats` está declarado en el contexto») era incorrecta y queda corregida aquí |
| V3 | ¿Existe `ctx.shell.create`? | **NO**: `ctx.shell` sólo tiene `hook` | sondeo: `ctx.shell keys: hook` |
| V4 | ¿`http.response` mide la respuesta completa? | **NO: sólo hasta las cabeceras HTTP** | proveedor local que transmite 61 fragmentos × 150 ms: cabeceras a los 121 ms, cuerpo completo a los 1084 ms |
| V5 | ¿Qué claves de cuota llegan por HTTP? | `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-requests` | cabeceras reales capturadas por el sondeo: fuente de cuota disponible y fiable |
| V6 | ¿Qué provoca el botón «Mover a segundo plano»? | La herramienta `shell` corre en primer plano con **timeout de 120 s por defecto**; al vencer (o con `ctrl+b`) el trabajo pasa a background | constante `xD=120000` y la rama `jobs.block(…) → r.background(…)` del binario. **No son permisos, ni Code Mode, ni subagentes, ni este plugin** |
| V7 | ¿Puede un plugin mover a background él mismo? | **NO** | V1 + V3: sólo el SDK HTTP (`POST /api/session/:sessionID/background`) o el TUI |

### 3.2 Verificado en esta etapa

| # | Comprobación | Resultado | Evidencia |
|---|---|---|---|
| V8 | ¿Puede el plugin leer el cuerpo de la respuesta en `http.response`? | **NO: rompe el stream** | variante A (lee `body.getReader()` hasta el final): opencode responde `ERR_INVALID_STATE: ReadableStream is locked`, reintenta 6 veces y **no produce ninguna respuesta** (exit 124). Variante B (no toca el cuerpo): 24 fragmentos entregados, exit 0. **La implementación pendiente de la sesión anterior estaba rota y se ha sustituido** |
| V9 | ¿Qué evento marca el fin de la generación del modelo? | **`session.step.streamed`**, y llega **antes** de que corran las herramientas | `http.request +4413` → `http.response headers +4463` → `session.step.started +4497` → `session.tool.called +4548` → **`session.step.streamed +4549`** → `session.tool.success +4877` → `session.step.ended +4877` (ms desde el arranque del plugin) |
| V10 | ¿`session.synthetic` funciona desde un plugin? | **SÍ** | `synthetic ok: {"id":"msg_…","type":"synthetic",…}` y la ejecución continuó sin errores |
| V11 | ¿Qué eventos llevan argumentos y resultado de una herramienta? | `session.tool.called` (`input`) y `session.tool.success` (`content`), ambos con `sessionID` | verificado con una llamada real a la herramienta `shell` |
| V12 | ¿La medición corregida funciona de extremo a extremo? | **SÍ** | `scripts/e2e-timing.sh`: `ok inference 878ms covers the whole 782ms generation, not just the headers` |
| V13 | ¿Qué causó el bucle de ~44 llamadas repetidas de la sesión anterior? | **el modelo**, no el router ni las herramientas | la sesión `ses_ddb61b491ffe3P0IJzQ924bCLw` tiene 29 llamadas idénticas (`grep -c PROBE …`) con resultado idéntico (`"0\n"`) en 40 s, más 31 de `cat …; git status …` y 27 de `grep -E '^## \|'`. **Nunca se compactó** (`time_compacting` vacío), el modelo no cambió ni una vez (todas las respuestas de `nvidia/stepfun-ai/step-5-preview`) y no hubo ningún error: cada resultado se entregó correctamente al modelo |
| V14 | ¿La detección de bucles funciona dentro de opencode? | **SÍ** | ejecución real con un proveedor local que pide la misma herramienta 7 veces: `loop ses_…: 4 identical calls in 1s (args 7dbee61833685b61); action warn, intervention 1/3` y el mensaje sintético llega a la sesión (`seq 48 synthetic "SYSTEM NOTICE (router): the same tool call has run 4 times…"`), el turno continúa y acaba bien |

### 3.4 Respuesta al bucle de la sesión anterior

Diagnóstico (V13): fue el **modelo**, no OpenCode, ni las herramientas, ni la compactación, ni el router.
La sesión nunca se compactó, el modelo no cambió ni una vez y cada resultado de herramienta se entregó
correctamente: el modelo perdió la pista de lo que ya había hecho con un contexto que llegó a 137 000
tokens en caché. Herramientas, router y compactación quedan descartados con datos, no con suposiciones.

Implementado: `src/loops.mts` (decisiones puras) + detección en el plugin sobre
`session.tool.called` / `session.tool.success`:

- **Sólo hashes.** De cada llamada se guarda un digest local de los argumentos y otro del resultado.
  Nunca el comando, nunca la respuesta, nunca una ruta: el detector responde «¿es lo mismo que
  antes?», nunca «¿qué decía?».
- **Distinguir sondeo legítimo de repetición estéril.** Un bucle es el **mismo par
  (argumentos, resultado)** repetido `loops.minRepeats` veces dentro de `loops.windowMs`. Un comando
  cuyo resultado *cambia* es una sesión trabajando (`git status` después de cada paso), y se cuenta
  aunque haya otras llamadas en medio (el caso A-B-A-B).
- **Avisar al modelo.** Con `loops.action: "warn"` (o `"model"`), un `session.synthetic` explica por
  números lo que pasa y pide otra estrategia. Verificado en V14.
- **Cambiar de modelo si persiste.** Con `loops.action: "model"`, se cambia a **otro** modelo (el
  actual se excluye al elegir, porque la adherencia del router devolvería el mismo) y sólo en una
  sesión que el router pueda mover: una sesión en un modelo elegido por el usuario **no** se toca.
- **Sin ciclos de recuperación infinitos.** `loops.cooldownMs` (10 min) de silencio tras cada
  intervención y `loops.maxPerSession` (3) de presupuesto: agotado, el router se calla para siempre en
  esa sesión.
- **Conserva el progreso.** El router no interrumpe el turno, no reejecuta nada y no toca ningún
  permiso: sólo observa, avisa y, como mucho, cambia el modelo en el siguiente paso.
- **Desactivado por defecto** (`loops.enabled: false`): nadie es vigilado si no lo pide.

### 3.3 Consecuencias para el diseño

- La tarea 1 («aprovechar la ejecución nativa en segundo plano») **no se puede resolver desde el
  plugin**: no hay API de plugin para crear shells de fondo ni para mover herramientas a background
  (V1, V3, V7). Lo honesto es (a) no bloquear nunca un hook con trabajo largo, (b) documentar al
  agente que use `background: true` en la herramienta `shell`, y (c) no introducir en el router
  esperas que requieran intervención manual.
- La cuota (tarea 3) se construirá sobre **cabeceras `x-ratelimit-*` + consumo propio acumulado**
  (V5), no sobre `session.stats` (V2).
- Las estadísticas se miden hasta que opencode dice que la generación acabó (V9), **sin tocar el
  cuerpo** (V8), y separan inferencia, herramientas, reintentos, compactación y espera de subagentes
  como fases distintas.
- La detección de bucles (tarea 2) se apoya en `session.tool.called` / `session.tool.success`
  (V11) con hashes locales de argumentos y resultados, y puede avisar al modelo con
  `session.synthetic` (V10) o cambiar de modelo, nunca aprobando permisos.
- Punto de restauración local: tag `restore-20261128` (commit `cbfdad6`), sin credenciales.

### 3.5 Autonomía y segundo plano (tarea 1)

Verificado en el binario de opencode 2.4.2 y con ejecuciones reales:

| Comprobación | Resultado |
|---|---|
| Parámetro nativo para trabajo largo | la herramienta `shell` acepta **`background: true`**: «Run the script in the background and return immediately with its job ID (useful for long-running work). You will be notified when it completes. DO NOT poll for completion.» |
| Tiempo en primer plano | `timeout` (opcional), **120 000 ms por defecto**; al vencer el trabajo pasa a background y opencode inyecta el aviso de no esperar. `ctrl+b` (o `POST /api/session/:sessionID/background`) hace lo mismo a mano |
| ¿Puede el plugin mover herramientas a background? | **NO** (V1, V3, V7). El router no lo intenta: no finge una capacidad que no tiene |
| ¿Cómo llegan instrucciones permanentes al agente? | `free.jsonc` → **`"instructions": ["ruta.md"]`** (verificado: el fichero instalado aparece en las instrucciones de la sesión) y `AGENTS.md`/`CLAUDE.md` del proyecto y de `~/.config/opencode` |

Implementado:

- `templates/agent-guidance.md`: la guía que se le da al agente — usar `background: true` en builds,
  pruebas, instalaciones y servidores; los 120 s reales; **no sondear** el trabajo en background;
  seguir con otro trabajo independiente mientras corre; subagentes sólo para trabajo
  independiente, nunca para esperar; no aprobar permisos en nombre del usuario.
- `install.sh --agent-guidance`: instala esa guía y la registura en `free.jsonc` (opcional, sin
  tocar nada más; reejecutar no duplica la entrada).
- El router **nunca bloquea un hook**: su trabajo largo (refresco de ranking, asignación de
  subagentes) corre en background con `autonomy.mts` (`mayStart`/`pruneInflight`: una sola tarea de
  cada tipo en vuelo, sin duplicados), y el reloj de inferencia sólo lee eventos, nunca espera.

### 3.6 Cuota con datos del proveedor (prioridad 4, primera parte)

| # | Comprobación | Resultado | Evidencia |
|---|---|---|---|
| V15 | ¿Llegan las cabeceras de cuota al hook `http.response`? | **SÍ** | proveedor local que las envía: `headers={"x-ratelimit-remaining-requests":"3","x-ratelimit-remaining-tokens":"4211","x-ratelimit-limit-requests":"60","x-ratelimit-reset-requests":"12s","retry-after":"7"}` |
| V16 | ¿El proveedor que se declara sin cupo queda en espera? | **SÍ** | ejecución real: `quota opencode: no requests left, held until … (0/60 left, resets in 120s)` y en `state.json`: `"opencode/*": {"until": <now+120s>, "klass":"quota"}` |

Implementado `src/quota.mts` + su lectura en `http.response`:

- Sólo números: `parseCount` / `parseReset` leen `x-ratelimit-remaining-requests`,
  `x-ratelimit-remaining-tokens`, `x-ratelimit-limit-requests`, `x-ratelimit-reset-requests`. Un
  proveedor que no dice nada queda «desconocido», **nunca** «sin cupo»: el silencio no es un cero.
- `verdict`: `out` (sin peticiones y la ventana no ha recargado), `low` (queda una, o el 2 % de la
  ventana), `ok`, `unknown`. Una respuesta parcial nunca borra un dato anterior.
- El proveedor sin cupo se pone en el **mismo cooldown de proveedor** que ya usaba el router
  (`<proveedor>/*`, clase `quota`), hasta exactamente el momento que el proveedor dijo: ni un minuto
  más. El turno en vuelo no se interrumpe.
- Nota honesta sobre `freeTier`: **fusiona** con los valores por defecto (añade, no reemplaza). Para
  *restringir* a unos proveedores concretos está `allowProviders`. Documentado en README, con prueba.

### 3.7 Selección por especialidad (prioridad 4, segunda parte)

`src/specialty.mts` re-pondera **los tableros que el ranking ya tiene** (el `pct` de cada fuente por
modelo) según el tipo de trabajo:

- Pesos por especialidad: `coding`, `algorithms`, `security`, `design`, `research`, `review`, `docs`.
  Cada uno pesa los tableros que le importan (`aa_coding`, `arena_agent`, …). Anulables desde
  `config.json` → `specialties`.
- **Un tablero en el que el modelo no está no es un cero**: la puntuación se normaliza sobre los
  pesos presentes, y un modelo sin ninguno de ellos conserva su puntuación general.
- Sólo actúa con clasificación suficiente (`SPECIALTY_MIN_CONFIDENCE = 0.5`). La confianza ahora
  cuenta también la evidencia de la especialidad (cuántas de sus palabras aparecieron), no sólo las
  señales de dificultad.
- Se aplica en **todos los modos** que reordenan (no sólo `adaptive`): con `free/auto` incluido, que
  es el que más se usa. Sin especialidad fiable, el orden es exactamente el del ranking.
- Verificado con dos pruebas de unidad: mismo ranking, tareas distintas → modelos distintos; y un
  modelo sin tableros de la especialidad conserva su puntuación general (ni premiado ni castigado).

### 3.8 Subagentes por conversación (prioridad 4, tercera parte)

`spreadSibling` (en `src/agents.mts`) reparte los modelos de los subagentes **por conversación**, no
por rol: los hermanos que importan son los que corren *ahora*.

- Cuando empieza el turno de una sesión hija, si hereda el modelo de su padre recibe uno de los
  modelos libres del router cuyo proveedor no es el del padre ni el de ningún hermano en marcha.
- Si el reparto es imposible (un solo proveedor, un solo candidato) recibe el mejor candidato
  disponible: un modelo propio sigue siendo mejor que el heredado.
- **Sólo se toca una sesión que el router ya considera suya**: una hija que ya corre un modelo libre
  del router se deja como está (no hay nada que repartir) y una sesión en un modelo elegido por el
  usuario nunca se toma.
- Se apaga con `agents.enabled: false`; el reparto porroles (`agents.spreadProviders`,
  `agents.maxPerProvider`) sigue igual para la asignación de roles.
- Tres pruebas de plugin: la hija recibe modelo de otro proveedor; dos hijas de la misma
  conversación acaban en proveedores distintos (y ninguno el del padre); una hija que ya tiene modelo
  libre propio no se toca.

### 3.9 Privacidad: solicitudes auxiliares (prioridad 4, cuarta parte)

| # | Comprobación | Resultado | Evidencia |
|---|---|---|---|
| V17 | ¿Se puede evitar la petición auxiliar del título? | **SÍ** | plugin de sonda: `title hook … result set` y **no aparece** `HTTP request out kind=title`, sólo `kind=primary` |

La petición del título lleva la conversación a cualquier modelo. En un proyecto con política
(`allowProviders` o `excludeProviders`), el router pone `result` con un título construido de la
primera frase del usuario (`localTitle`, sólo memoria: 60 caracteros, una línea) y **no sale ninguna
petición auxiliar**. Sin política, el título se deja a opencode.

Pruebas: `localTitle` (recorta, colapsa espacios, ignora al asistente, vacío → `undefined`) y una de
plugin (proyecto privado → título local + log; proveedor permitido → sin tocar; sin política → sin
interferir).

### 3.10 Estabilización (etapa 17)

Cuatro frentes, en el orden en que se pidieron.

**1. `scripts/e2e-token-limits.sh` rehecho y diagnosticable.**
- `KEEP=1` conserva todo el directorio de diagnóstico; un único trap `EXIT` centraliza la limpieza y
  es seguro ante `INT`/`TERM`; cada etapa escribe su duración en `stages.log` y cada turno su estado
  en `turns.log`. Un timeout (`124/137/143`) ya no se confunde con cualquier otra salida no cero.
- La preparación deja de depender de la red y del refresco del ranking: una sonda lee el catálogo
  local de opencode, se escribe un `ranking.json` fijo de dos modelos antes de los turnos,
  `allowProviders:["opencode"]` y `FREE_ROUTER_RANKING=1` impiden proveedores reales y refrescos.
- El fallo `FAIL: the model that refused is not on cooldown` **no era un timeout**: el camino
  correcto de `tooLarge` aprende el techo en `cache/token-limits.json`, no un cooldown. La prueba
  verifica ahora ese límite aprendido. Resultado: **42 s**, sin red y sin cuota.

**2. Dos carreras reales eliminadas.**
- `onTooLarge` fija `e.decision = { retry: false }` **antes** de cualquier `await`: un failover por
  tamaño interrumpido ya no puede resucitar el reintento largo del proveedor. El camino
  `kind === "context"` restaura explícitamente la decisión original (opencode compacta y reintenta).
- La asignación inicial de subagentes se movió a `backgroundJob`: `setup` registra los hooks
  esenciales aunque `agent.list`/`transform`/`reload` no respondan. Prueba nueva con una puerta que
  no se abre hasta después de enrutar una sesión.

**3. Antibucles activo por defecto sólo en Adaptive, y compactación privada.**
- `loops.enabled` admite `true | false | "adaptive"`; el valor por defecto es `"adaptive"`, `false`
  es opt-out explícito y `true` conserva el comportamiento global anterior. `Turn.mode` se actualiza
  en `onPrompt`, en el failover, en `onTooLarge` y en el reintento de `free/auto`, así que el modo
  que manda es el de la petición en curso. El detector no hashea nada si el modo no lo permite,
  exige ser dueño de la sesión antes de avisar cuando `action === "model"`, reutiliza
  dificultad/especialidad/confianza del turno, actualiza `activeModel`/`modelStartedAt` al mover y no
  permite dos intervenciones concurrentes por sesión. También cuenta `session.tool.input.started`
  (el nombre de la herramienta entra en el digest) y `session.tool.failed`.
- La compactación pedida por el router se rechaza si el proveedor del modelo actual está prohibido
  por la política del proyecto, y el nuevo hook `compaction` pone `result.summary` con
  `localSummary` (sólo memoria: preguntas del usuario y última respuesta, 2000 caracteres) cuando
  opencode elige un proveedor prohibido. Con proveedor permitido o sin política no interfiere.

**4. Privacidad y selección segura, con pruebas que lo demuestran.**
- Un modelo `deprecated` o `enabled:false` no se elige aunque el ranking lo nombre, ni como último
  recurso: sin alternativas el error sale a la superficie.
- Los subagentes de un proyecto privado sólo reciben modelos de proveedores permitidos.
- Ningún archivo que el router escribe conserva prompt, comando de herramienta ni su salida: una
  prueba recorre todos los archivos del directorio tras un turno con tres secretos distintos.

**E2E nuevo: `scripts/e2e-loops.sh`.** Hermético (sonda de catálogo local, ranking fijo,
`free/adaptive`, `allowProviders:["opencode"]`, `FREE_ROUTER_RANKING=1`, endpoint SSE local). El
primer modelo repite siempre la misma llamada `shell`; el alternativo responde otra y termina con
`RECOVERED`. Verifica que el aviso va **en el cuerpo de la primera petición posterior** a la tercera
repetición, que esa petición ya va al **otro** modelo (la carrera temida no existe: el cambio se
aplica antes de que opencode construya la siguiente petición), que el alternativo continúa y
termina, y que ninguna petición vuelve al modelo atascado (sin ciclo A→B→A). El `loops.enabled` del
config va ausente a propósito: el valor por defecto es parte de lo que se comprueba.

## 4. Decisiones técnicas

| Decisión | Motivo |
|---|---|
| Trabajar sobre la copia `free-router-dev.iRSGkH`, nunca sobre `opencode-free-router-runtime` | Es el router que sirve esta sesión |
| Sin git en la copia: se versiona localmente (`git init` + commit por etapa) para poder restaurar | No hay VCS en la copia de desarrollo |
| Compactación: usar la nativa de OpenCode (`ctx.session.compact`) en lugar de una propia | Evita consumir cuota con resúmenes propios y es la capacidad nativa |
| Política con todos los modelos enfriando: fallar cerrado (configurable `allCooling: "wait"`) | Evita mandar el contexto a un modelo suspendido |
| Proveedores HTTP simulados para pruebas de cuotas/stream/tokens (`scripts/e2e-token-limits.sh`) | No consumir cuota real |
| La ventana de un modelo es `min(limit.input, limit.context)`, igual que hace OpenCode | Una sola definición para el router y para la compactación |
| Un error de tamaño registra el límite que declara el proveedor como techo duro del modelo | Es una cifra publicada, no una estimación |
| Error de tamaño de ventana: no se cambia de modelo si ninguno cabe; OpenCode compacta y reintenta | Su recuperación nativa ya lo hace; una compactación propia sería duplicada |
| Error de cuota por minuto (TPM/TPD): se compacta y el turno falla, no se reintenta | Ningún reintento puede entrar en el límite por minuto |
| `install.sh`/`uninstall.sh`/`e2e` copian y borran todos los módulos de `src/` | Antes faltaban `adaptive.mts`, `scoring.mts` y `performance.mts`: una instalación nueva no cargaba el plugin |
| `templates/free.jsonc` declara `auto`, `nix`, `quality`, `efficient`, `adaptive` y compactación local (`summary`) | El código ya los admitía; la instalación estable los tenía y la plantilla no |

## 5. Archivos modificados

| Etapa | Archivo | Cambio |
|---|---|---|
| 1-2 | `src/tokens.mts` (nuevo) | Estimación de contexto, ventana real de un modelo, límites aprendidos (`cache/token-limits.json`), veredicto de encaje |
| 1-2 | `src/lib.mts` | `limit.input/output` en `ModelInfo` y `decodeModel`; `parseTokenLimit`; decisión `tooLarge` en `classifyFailure`; secciones de config `contextHeadroom`, `learnLimits`, `compact`, `agents`, `projects`, `allCooling`, `allowProviders`, cooldown `context`; `projectPolicies`/`projectConfig` |
| 1-2 | `src/plugin/index.ts` | Tamaño de sesión y compactación nativa (`createSizes`), elección con filtro de tamaño, `onTooLarge`, hook `context` para medir la petición, política de proyecto en `setup` |
| 1-2 | `src/performance.mts` | Eventos enriquecidos (inferencia/herramientas, dificultad, especialidad), rotación a 1 MiB, ventana de 7 días |
| 1-2 | `test/tokens.test.ts` (nuevo) | 9 pruebas de estimación, ventana, límites, proyectos y config |
| 1-2 | `test/plugin.test.ts` | Falso con `context`/`compact`/hook `context`; 8 pruebas nuevas de tokens y compactación |
| 1-2 | `test/lib.test.ts` | Expectativa de `decodeModel` ampliada a `limit.input`/`limit.output` (la fixture real los trae) |
| 1-2 | `test/rank.test.ts`, `test/scripts.test.ts` | Tipado estricto y lista completa de módulos instalados/desinstalados |
| 1-2 | `scripts/install.sh`, `scripts/uninstall.sh`, `scripts/e2e-failover.sh` | Copiar/borrar los seis módulos de `src/` |
| 1-2 | `scripts/e2e-token-limits.sh` (nuevo) | e2e con proveedores HTTP simulados: 429 TPM, failover, límite aprendido, sticky, fail-fast |
| 1-2 | `templates/free.jsonc`, `templates/config.example.json` | Modos virtuales completos y claves de config nuevas |
| 1-2 | `PROGRESO.md`, CHANGELOG pendiente | Este archivo |
| 17 | `scripts/e2e-token-limits.sh` | KEEP, trap EXIT único, etapas con tiempos, sonda de catálogo + ranking fijo, límite aprendido en lugar de cooldown |
| 17 | `scripts/e2e-loops.sh` (nuevo) | e2e hermético del antibucles: aviso en el cuerpo, cambio real de modelo, recuperación, sin ciclo |
| 17 | `src/plugin/index.ts` | fail-safe de `onTooLarge`, subagentes en `backgroundJob`, `Turn.mode` vivo, hook `compaction`, `sizes.compact` con modelo |
| 17 | `src/loops.mts`, `src/lib.mts` | `loopsFor` y `loops.enabled: true \| false \| "adaptive"` (por defecto `"adaptive"`), eventos `tool.input.started`/`tool.failed` |
| 17 | `src/tokens.mts` | `localSummary`: resumen de compactación sin modelo |
| 17 | `templates/config.example.json`, `test/lib.test.ts` | `loops.enabled: "adaptive"` y prueba de que la plantilla coincide con los defaults |
| 17 | `test/plugin.test.ts`, `test/tokens.test.ts`, `test/scripts.test.ts` | 12 pruebas nuevas: carreras, modo por defecto, compactación privada, suspendidos, subagentes privados, privacidad de archivos |

## 6. Resultados de pruebas

| Momento | Comando | Resultado |
|---|---|---|
| Referencia inicial | `node --test test/*.test.ts` | 81 pruebas, 0 fallos |
| Tras etapas 1-2 | `node --test test/*.test.ts` | 98 pruebas, 0 fallos |
| Tras etapas 3 | `node --test test/*.test.ts` | 105 pruebas, 0 fallos |
| Tras etapas 4-7 | `node --test test/*.test.ts` | 125 pruebas, 0 fallos |
| Tras etapas 1-7 | `npx tsc` (TypeScript 7 strict) | sin errores (la línea base tenía 12) |
| Tras etapas 1-2 | `./scripts/e2e-token-limits.sh` | **PASS** (failover por límite de tokens, límite aprendido, sticky, fail-fast) |
| Tras etapas 1-7 | `./scripts/e2e-token-limits.sh` | **PASS** (~6 min porque refresca el ranking) |
| **Esta sesión** | `node --test test/*.test.ts` | **195 pruebas, 0 fallos** |
| **Esta sesión** | `npx tsc` | **sin errores** |
| **Esta sesión** | `./scripts/e2e-timing.sh` (nuevo) | **PASS** — `inference 878ms covers the whole 782ms generation` |
| **Esta sesión** | `./scripts/e2e-quota.sh` (nuevo) | **PASS** — retención de 120 s exactos desde el reloj del proveedor, turno en vuelo intacto, turno nuevo falla rápido, proveedor silencioso intacto |
| **Esta sesión** | `./scripts/e2e-install.sh` (nuevo) | **PASS** — instalación temporal, carga, desinstalación y fuentes establecidas intactas |
| Etapa 17 | `node --test test/*.test.ts` | **207 pruebas, 0 fallos** |
| Etapa 17 | `npx tsc` | **sin errores** |
| Etapa 17 | `./scripts/e2e-token-limits.sh` | **PASS en 42 s** — sonda 9 s + tres turnos de ~11 s; sin red ni cuota |
| Etapa 17 | `./scripts/e2e-loops.sh` (nuevo) | **PASS** — 4 llamadas idénticas, aviso en el cuerpo de la siguiente petición ya al modelo alternativo, `RECOVERED`, sin vuelta al modelo atascado |
| Etapa 17 | `./scripts/e2e-timing.sh`, `e2e-quota.sh`, `e2e-install.sh` | **PASS** los tres, en la misma pasada |

Distribución de las pruebas nuevas: `tokens.test.ts` (9), `agents.test.ts` (4),
`adaptive.test.ts` (7), `performance.test.ts` (5) y 15 en `plugin.test.ts`
(tamaño/compactación, límites aprendidos, subagentes, políticas de proyecto, tiempo de
inferencia frente a herramientas).

## 7. Problemas encontrados

1. `install.sh` no copiaba `adaptive.mts`, `scoring.mts` ni `performance.mts` → una instalación nueva
   no cargaba el plugin. Corregido (etapa 1-2).
2. `templates/free.jsonc` sólo declaraba `auto` y `nix`, mientras el código ya enrutaba
   `quality`, `efficient` y `adaptive`. Corregido.
3. La línea base tenía 12 errores de tipos (`npx tsc`), todos en código del fork
   (`scoring.mts`, `plugin/index.ts`, `rank.test.ts`). Corregidos todos.
4. `messageTokens` debía incluir los tokens de salida: lo que genera el modelo permanece en la
   conversación y cuenta en la siguiente petición.
5. El e2e con proveedores simulados costó más de lo previsto: opencode 2.4.2 **no materializa
   proveedores declarados en la config** cuyo paquete npm (`@ai-sdk/openai-compatible`) no está
   instalado, así que un proveedor falso nunca aparece en `model.list`. La solución fue apuntar el
   proveedor integrado `opencode` a un endpoint local (`providers.opencode.settings.baseURL`) y
   restringir `freeTier` a ese proveedor, para que ninguna petición salga del equipo.
6. La asignación de subagentes y el refresco de ranking en segundo plano provocaron carreras con el
   e2e (el ranking escrito a mano se sobrescribía). El e2e ahora espera al catálogo real y escribe su
   ranking de dos modelos después.
7. El e2e de límites contaba cualquier salida no cero como «el turno no terminó en 120 s», así que un
   fallo de aserción se diagnosticaba como timeout. Además su preparación refrescaba el ranking real.
   Rehecho con ranking fijo y estados distinguidos: el supuesto timeout no se reproduce (etapa 17).
8. Un failover por tamaño interrumpido entre el cambio de modelo y la escritura de la decisión podía
   devolver el reintento largo del proveedor. La decisión se fija antes del primer `await`.
9. La asignación opcional de subagentes retenía el registro de los hooks de sesión: si la API de
   agentes no respondía, el router no enrutaba nada. Movida a segundo plano.
10. La sonda del catálogo del e2e de bucles hablaba con el mismo endpoint falso que el turno medido,
    y sus peticiones contaminaban las aserciones. El registro se trunca al terminar la sonda.

## 8. Limitaciones conocidas

- La instalación estable (`opencode-free-router-runtime`) **no se ha tocado**: sus fuentes mantienen
  su mtime anterior al inicio de este trabajo (sólo escriben en caliente sus archivos de ejecución).
- Los e2e con proveedores simulados **ya no refrescan el ranking real**: cada uno sondea el catálogo
  local de opencode y escribe su propio `ranking.json` fijo, así que no necesitan Hugging Face ni
  consumen cuota. `e2e-token-limits.sh` (~42 s) y `e2e-loops.sh` (~25 s) fijan además
  `FREE_ROUTER_RANKING=1` y `allowProviders:["opencode"]` para que ningún refresco ni proveedor real
  pueda interferir.
- OpenCode 2.4.2 no materializa proveedores declarados en la config cuyo paquete npm no esté
  instalado: para simular un endpoint hay que apuntar un proveedor integrado (p. ej. `opencode`) a
  una dirección local.
- Lo que opencode entrega al hook `retry` sobre el error del proveedor varía: el mensaje puede venir
  sin el cuerpo de la respuesta, así que el límite aprendido sólo se registra cuando la cifra llega
  como texto. El camino alternativo (cooldown + failover) siempre funciona.
- `session.context()` da los tokens reales del último mensaje; sin ninguno (sesión nueva o sin
  respuestas) se estima por caracteres (4 por token + 15%).
- La compactación nativa se aplica en el siguiente límite de paso: la petición en vuelo todavía
  lleva el contexto completo, así que tras compactar se elige el modelo con la ventana más grande
  disponible.
- Las políticas por proyecto se resuelven con el proyecto donde se carga el router
  (`ctx.location.project`), que es como ejecuta `opencode-free` (un servidor privado por directorio).
- El límite aprendido de un proveedor se trata como techo por petición; un TPM real puede ser más
  alto en otro momento, así que es una estimación conservadora.