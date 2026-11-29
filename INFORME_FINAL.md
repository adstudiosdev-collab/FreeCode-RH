# INFORME FINAL — opencode-free-router (copia de desarrollo)

- **Copia de trabajo:** `/mnt/d/Proyectos/Programas/free-router-dev.iRSGkH`
- **Instalación estable (intacta):** `/mnt/d/Proyectos/Programas/opencode-free-router-runtime`
- **Base de partida:** commit `94b3cc8` del repo local de esta copia
- **Estado actual:** commit `489fb96` (16 commits). opencode del host: **v2.4.2**; SDK de plugin
  usado para tipos: `@opencode/plugin` **2.0.32**.
- **Punto de restauración local:** tag `restore-20261128` (commit `cbfdad6`), sin credenciales.
- **Pruebas:** `node --test test/*.test.ts` → **195 pruebas, 0 fallos**; `npx tsc` → sin errores.
- **La versión nueva NO se ha instalado sobre la estable** (ver "Instalación").

> Todo lo que este informe afirma como hecho está verificado por una prueba automática o por una
> ejecución real contra opencode 2.4.2 con proveedores locales simulados. Lo que no lo está, aparece
> en "Pendiente" con el motivo.

---

## 1. Lo que se pidió, y en qué quedó

| Prioridad | Petición | Estado | Verificación |
|---|---|---|---|
| 1 | Detección del bucle de herramientas | **Completada** | diagnóstico con datos + `src/loops.mts` + 12 pruebas unitarias y 6 de plugin + ejecución real (V14) |
| 2 | Autonomía y segundo plano | **Completada** | `autonomy.mts`, guía para el agente, `install.sh --agent-guidance`; V6, V7, V15 y una ejecución real que carga la guía |
| 3 | Corrección del tiempo de inferencia | **Completada** | medición hasta el final de la generación (V8, V9, V12) + atribución con reintentos, subagentes y paralelos |
| 4a | Cuota con cabeceras reales | **Completada** | `src/quota.mts` + `scripts/e2e-quota.sh` (V15, V16) |
| 4b | Selección por especialidad | **Completada** | `src/specialty.mts` + 7 pruebas unitarias y 2 de plugin |
| 4c | Fuentes y categorías de benchmarks | **Completada** | la atribución ya sólo nombra las fuentes alcanzadas; pesos por especialidad sobre los tableros reales |
| 4d | Subagentes por conversación | **Completada** | `spreadSibling` + 3 pruebas de plugin |
| 4e | Privacidad: solicitudes auxiliares | **Completada** | hook `title` con resultado local (V17) + prueba de plugin |
| 4f | Pruebas end-to-end | **Completada** | `e2e-timing.sh`, `e2e-quota.sh` (nuevos) y `e2e-install.sh` |
| 4g | Instalación temporal y restauración | **Completada** | `e2e-install.sh` + sección 6 de este informe |

---

## 2. El bucle de herramientas (prioridad 1): qué lo causó y qué se hizo

### 2.1 El diagnóstico, con datos

La sesión anterior (`ses_ddb61b491ffe3P0IJzQ924bCLw`) repitió el mismo comando 29 veces en 40
segundos, con **exactamente la misma respuesta** cada vez. Reconstruido desde la base de datos de
opencode:

- **29 llamadas idénticas** (`grep -c PROBE …`) con resultado idéntico (`"0\n"`), más 31 de
  `cat …; git status …` y 27 de `grep -E '^## |^###'` sobre el mismo fichero.
- **La sesión nunca se compactó** (`time_compacting` vacío) → la compactación queda descartada.
- **El modelo no cambió ni una vez** (todas las respuestas de `nvidia/stepfun-ai/step-5-preview`) →
  el router queda descartado.
- **Ningún error**: cada resultado se entregó correctamente al modelo (`content:
  [{type:"text",text:"0\n"}]`) → las herramientas quedan descartadas.

**Conclusión: fue el modelo.** Con un contexto que llegó a 137 000 tokens en caché, perdió la pista
de lo que ya había hecho. No es un fallo del sistema: es el comportamiento que hay que detectar.

### 2.2 Lo implementado

`src/loops.mts` (decisiones puras) + lectura de `session.tool.called` / `session.tool.success` en el
plugin:

- **Sólo hashes.** De cada llamada se guarda un digest local de los argumentos y otro del
  resultado. Nunca el comando, nunca la respuesta, nunca una ruta. Hay una prueba que lo comprueba
  con un secreto dentro.
- **Sondeo legítimo frente a repetición estéril.** Un bucle es el **mismo par (argumentos,
  resultado)** repetido `loops.minRepeats` veces dentro de `loops.windowMs`, aunque haya otras
  llamadas en medio (el caso A-B-A-B). Un comando cuyo resultado *cambia* es una sesión trabajando.
- **Avisar al modelo** (`loops.action: "warn"`): un `session.synthetic` con lo que pasa, por
  números, y lo que hacer en su lugar. Verificado en una ejecución real: el mensaje llega a la
  sesión (seq 48 del mensaje sintético) y el turno continúa.
- **Cambiar de modelo** (`loops.action: "model"`): una vez por enfriamiento, a un modelo
  **distinto** (el actual se excluye al elegir, porque la adherencia del router devolvería el mismo)
  y **sólo en una sesión que el router pueda mover**. Una sesión en un modelo elegido por el usuario
  no se toca: hay una prueba exacta para eso.
- **Sin ciclos de recuperación infinitos.** `loops.cooldownMs` (10 min) de silencio tras cada
  intervención y `loops.maxPerSession` (3) de presupuesto: agotado, el router se calla.
- **Conserva el progreso.** No interrumpe el turno, no reejecuta nada, no toca permisos.
- **Desactivado por defecto** (`loops.enabled: false`): nadie es vigilado si no lo pide.

---

## 3. Autonomía y segundo plano (prioridad 2)

Verificado contra el binario de opencode 2.4.2 y con ejecuciones reales:

| Comprobación | Resultado |
|---|---|
| Parámetro nativo para trabajo largo | la herramienta `shell` acepta **`background: true`**: «Run the script in the background and return immediately with its job ID… You will be notified when it completes. DO NOT poll for completion.» |
| Tiempo en primer plano | `timeout`, **120 000 ms por defecto**; al vencer el trabajo pasa a background y opencode inyecta el aviso de no esperar. `ctrl+b` o `POST /api/session/:sessionID/background` hacen lo mismo a mano |
| ¿Puede un plugin mover herramientas a background? | **NO** (`ctx.session` no tiene `background`; `ctx.shell` sólo tiene `hook`). El router no lo intenta: no finge una capacidad que no tiene |
| ¿Cómo llegan instrucciones permanentes? | `free.jsonc` → **`"instructions": ["ruta.md"]`** (verificado: el fichero instalado aparece en las instrucciones de la sesión) y `AGENTS.md`/`CLAUDE.md` |

- `templates/agent-guidance.md`: la guía que se le da al agente (background para builds, pruebas,
  instalaciones y servidores; los 120 s reales; no sondear; seguir con otro trabajo independiente;
  subagentes sólo para trabajo independiente; no aprobar permisos por el usuario).
- `install.sh --agent-guidance`: instala esa guía y la registra en `free.jsonc` (opcional, sin tocar
  nada más; reejecutar no duplica la entrada).
- El router **nunca bloquea un hook**: su trabajo largo corre en background con `autonomy.mts`
  (`mayStart`/`pruneInflight`: una sola tarea de cada tipo en vuelo, sin duplicados) y el reloj de
  inferencia sólo lee eventos, nunca espera.

---

## 4. Estadísticas (prioridad 3): la medición corregida

### 4.1 El fallo encontrado

La implementación pendiente de la sesión anterior leía el cuerpo de la respuesta en el hook
`http.response`. **Rompía el stream**: verificado experimentalmente, opencode respondía
`ERR_INVALID_STATE: ReadableStream is locked`, reintentaba seis veces y no producía ninguna
respuesta. La variante de control (sin tocar el cuerpo) entregaba los 24 fragmentos sin problemas.

### 4.2 La corrección

El reloj se para con la señal que opencode mismo emite: **`session.step.streamed`**, que llega
**antes** de que corran las herramientas de ese paso (verificado: `session.tool.called +4548` →
`session.step.streamed +4549` → `session.tool.success +4877`). El cuerpo no se toca nunca.

- `scripts/e2e-timing.sh` (nuevo): `ok inference 878ms covers the whole 782ms generation, not just
  the headers`, con el texto de la respuesta intacto y sin contenido en las métricas.
- **Atribución verificada** con pruebas para: peticiones paralelas (cada sesión con su reloj),
  reintentos (la espera se mide como el tiempo que **realmente** tarda, no el retraso *declarado*,
  que podía ser mayor que el turno), compactación, espera de subagentes (sólo el solapamiento con el
  turno del padre) y herramientas (nunca contadas como tiempo del modelo).
- Un turno sin generación no registra un cero que parezca una medida, y una respuesta abortada
  antes de terminar se liquida donde ocurre, sin filtrarse al turno siguiente.

---

## 5. Las mejoras de la prioridad 4

### 5.1 Cuota con datos del proveedor

`src/quota.mts` lee `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`,
`x-ratelimit-limit-requests` y `x-ratelimit-reset-requests` (verificado: llegan intactos al hook).
Un proveedor que dice que no le quedan peticiones se pone en el **mismo cooldown de proveedor** que
ya usaba el router (`<proveedor>/*`, clase `quota`), hasta exactamente el momento que dijo.
`scripts/e2e-quota.sh` lo comprueba de extremo a extremo contra el reloj propio del proveedor.

El silencio no es un cero: un proveedor que no dice nada queda «desconocido», una respuesta parcial
nunca borra un dato anterior, y quedar una sola petición se avisa antes de gastarla.

### 5.2 Selección por especialidad

`src/specialty.mts` re-pondera **los tableros que el ranking ya tiene** (el `pct` de cada fuente por
modelo) según el trabajo: `coding`, `algorithms`, `security`, `design`, `research`, `review`,
`docs`. Anulables desde `config.json` → `specialties`.

- Un tablero en el que el modelo no está **no es un cero**: la puntuación se normaliza sobre los
  pesos presentes, y un modelo sin ninguno conserva su puntuación general (ni premiado ni castigado).
- Sólo actúa con clasificación suficiente; la confianza ahora cuenta también la evidencia de la
  especialidad (cuántas de sus palabras aparecieron), no sólo las señales de dificultad.
- Se aplica en todos los modos que reordenan, `free/auto` incluido. Sin especialidad fiable, el orden
  es exactamente el del ranking.

### 5.3 Fuentes y categorías de benchmarks

- La `attribution` del ranking ahora nombra **las fuentes que la ejecución alcanzó**: sin
  `ARTIFICIAL_ANALYSIS_API_KEY` esos tableros están vacíos y el ranking ya no los acredita. Prueba
  con las dos redacciones.
- Los pesos por especialidad usan los nombres reales de los tableros; hay una prueba que falla si un
  peso apunta a un tablero que el ranking no produce.
- Nota honesta: `freeTier` **fusiona** con los valores por defecto (añade, no reemplaza). Para
  *restringir* a unos proveedores concretos está `allowProviders`. Documentado en el README y con
  prueba.

### 5.4 Subagentes por conversación

`spreadSibling` reparte los modelos de los subagentes **por conversación**: cuando empieza el turno de
una sesión hija que heredó el modelo de su padre, recibe uno de los modelos libres del router cuyo
proveedor no es el del padre ni el de ningún hermano **en marcha** (un hermano terminado deja de
sujetar un proveedor). Si el reparto es imposible, recibe el mejor candidato disponible. Sólo se toca
una sesión que el router ya considera suya; una hija que ya tiene modelo libre propio se deja en paz.

### 5.5 Privacidad: solicitudes auxiliares

La petición del título lleva la conversación a cualquier modelo. Verificado que poniendo `result` en
el hook `title` **la petición no sale**: en un proyecto con política (`allowProviders` o
`excludeProviders`), el router pone un título construido de la primera frase del usuario (una línea,
60 caracteres, sólo memoria) y no se hace ninguna petición auxiliar. Sin política, el título se deja
a opencode.

---

## 6. Instalación temporal y restauración

`scripts/e2e-install.sh` (nuevo) hace el ciclo completo **sin tocar ninguna instalación establecida**:

1. instala en un directorio desechable (con un `opencode` falso que sólo informa la versión);
2. comprueba que se copiaron **todos** los módulos que el router carga (10), que es justo lo que una
   instalación nueva necesita para no romperse;
3. ejecuta opencode una vez con ese plugin y verifica que carga y que `free/auto` se enruta — sin
   llamar a ningún modelo real, porque `allowProviders: ["free"]` no deja ninguno elegible;
4. desinstala y verifica que los ficheros del usuario sobreviven y que el código y el wrapper se van;
5. **comprueba que las fuentes de las instalaciones establecida y experimental conservan su mtime**,
   es decir, que nada fuera del directorio temporal se escribió.

Nota importante que el propio check destapó: `FREE_ROUTER_DIR` se hereda del entorno, así que una
shell que ya corre un router apuntaría una instalación nueva a él. El e2e lo fija explícitamente al
directorio temporal.

Para instalarla de verdad, sobre una copia de seguridad previa de la estable:

```sh
cp -a /mnt/d/Proyectos/Programas/opencode-free-router-runtime \
      /mnt/d/Proyectos/Programas/opencode-free-router-runtime.backup-$(date +%Y%m%d-%H%M%S)
cd /mnt/d/Proyectos/Programas/free-router-dev.iRSGkH
./scripts/install.sh            # añade --bb si usas el agente de bb
                               # añade --agent-guidance para la guía del agente
```

`install.sh` copia los diez módulos de `src/`, **no sobrescribe** `free.jsonc`, `config.json`,
`pins.json`, `providers.env`, `ranker.env`, `ranking.json` ni `state.json`, y sólo reescribe la
entrada `plugin` → `plugins` de un `free.jsonc` antiguo.

### Restaurar

```sh
./scripts/uninstall.sh            # quita el código y el wrapper, conserva tus ficheros
cp -a <copia-de-seguridad>/. /mnt/d/Proyectos/Programas/opencode-free-router-runtime/
```

O desde esta copia de desarrollo, que tiene cada etapa en su commit:

```sh
git checkout 94b3cc8 -- src test templates scripts   # estado inicial del fork
git log --oneline                                      # las 16 etapas
git checkout restore-20261128 -- src test templates scripts   # el estado con el que empezó esta sesión
```

Si algo quedara a medias, basta con reinstalar la versión anterior: ninguna mejora nueva escribe en
sitios que la anterior no conozca salvo `cache/token-limits.json`, que se puede borrar sin más.

---

## 7. Resultados de las pruebas

| Comando | Resultado |
|---|---|
| `node --test test/*.test.ts` | **207 pruebas, 0 fallos** |
| `npx tsc` (strict, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | sin errores |
| `./scripts/e2e-token-limits.sh` | **PASS en 42 s** — failover por límite de tokens, límite aprendido, sticky, fail-fast; ranking fijo, sin red ni cuota |
| `./scripts/e2e-loops.sh` | **PASS** — aviso en el cuerpo de la siguiente petición, ya al modelo alternativo; recuperación y sin ciclo A→B→A |
| `./scripts/e2e-timing.sh` | **PASS** — `inference 883ms covers the whole 787ms generation` |
| `./scripts/e2e-quota.sh` | **PASS** — proveedor sin cupo retenido 120 s exactos, turno en vuelo intacto, turno nuevo falla rápido, proveedor silencioso intacto |
| `./scripts/e2e-install.sh` | **PASS** — instalación temporal, carga, desinstalación y fuentes establecidas intactas |
| `./scripts/e2e-failover.sh` | **no ejecutado**: consume cuota real de Zen |

Reparto de las pruebas nuevas de aquella sesión: `loops.test.ts` (12), `quota.test.ts` (9),
`specialty.test.ts` (7), `tokens.test.ts` (1 de `localTitle`), `agents.test.ts` (3 de
`spreadSibling`), `rank.test.ts` (1 de atribución) y 14 en `plugin.test.ts` (bucle, cuota,
especialidad, reparto de subagentes, título local, y las fases del tiempo). Los e2e cubren además
`e2e-timing.sh`, `e2e-quota.sh` y `e2e-install.sh`.

La estabilización posterior (sección 10) añade 12 pruebas más y el e2e `e2e-loops.sh`.

---

## 8. Limitaciones conocidas

- **La detección de bucles mide repetición, no inutilidad.** Un modelo que hace 30 cosas distintas
  sin avanzar no es un bucle para el router. Se detecta lo que se puede ver: lo mismo, con la misma
  respuesta.
- **El aviso al modelo es una sugerencia.** `session.synthetic` entrega el mensaje, pero el modelo
  puede ignorarlo; por eso existe también el cambio de modelo, y por eso el presupuesto por sesión es
  limitado.
- **La cuota leída de cabeceras es lo que el proveedor dijo, cuando lo dijo.** Un proveedor que no
  envía esas cabeceras queda «desconocido»; el router no inventa un cero. Y un TPM real puede ser más
  alto que la ventana que el proveedor declaró.
- **La especialidad sólo reordena lo que los tableros ya dicen.** No hay benchmarks por especialidad
  más allá de esos tableros, así que la re-ponderación es sobre los mismos datos, no sobre datos
  nuevos. Un modelo sin tableros de la especialidad conserva su puntuación general.
- **El reparto de subagentes por conversación sólo actúa al empezar el turno de la hija.** No
  rebalancea conversaciones en marcha.
- **`freeTier` fusiona con los valores por defecto.** Quien quiera restringir debe usar
  `allowProviders`; está documentado, pero sigue siendo una sorpresa para quien no lo lee.
- **No se ha probado contra la instalación estable**, y el e2e antiguo (`e2e-failover.sh`) necesita
  red y modelos reales de Zen, así que no se ejecutó.
- **Los e2e con proveedores simulados ya no descargan leaderboards**: cada uno sondea el catálogo
  local de opencode y escribe su propio ranking fijo. `e2e-token-limits.sh` tarda ~42 s y
  `e2e-loops.sh` ~25 s; ninguno hace peticiones de IA reales.
- `npm run lint:sh` sigue sin ejecutarse: `shellcheck` no está instalado en este entorno (los scripts
  pasan `sh -n` y los e2e se ejecutan de verdad).

---

## 9. Pendiente

- **Probar el plugin dentro de opencode con subagentes reales.** El reparto por conversación está
  cubierto por pruebas unitarias y de plugin con contexto simulado; falta la carrera real con dos
  subagentes en paralelo, que no se puede provocar sin un modelo que los lance.
- **Cuotas diarias acumuladas por proveedor.** Las cabeceras dan la ventana actual; no hay forma de
  saber el consumo del día salvo llevando la cuenta uno mismo, y eso es una estimación, no un dato.
- **Calidad de respuesta.** Las métricas miden funcionamiento, no bondad: no hay señal de contenido.
- **`npm run test:coverage`** no se ha ejecutado (no es un fallo: no estaba en el alcance).
- **Los e2e dependen del catálogo local de opencode**, no de la red: sin ningún modelo gratuito con
  herramientas en ese catálogo fallan con un mensaje claro. `e2e-failover.sh` sigue siendo el único
  que necesita red y cuota real, y no se ejecuta.

---

## 10. Estabilización posterior

Sesión dedicada a fiabilidad, sin funcionalidades generales nuevas.

**El e2e de límites ya dice la verdad.** `scripts/e2e-token-limits.sh` tenía dos defectos que se
retroalimentaban: contaba cualquier salida no cero como «el turno no terminó en 120 s» y preparaba el
escenario refrescando el ranking real. Ahora `KEEP=1` conserva el diagnóstico, un único trap `EXIT`
limpia también ante `INT`/`TERM`, cada etapa anota su tiempo y un timeout (`124/137/143`) se distingue
de cualquier otro fallo. El catálogo se lee con una sonda local y el ranking es un archivo fijo
(`FREE_ROUTER_RANKING=1`, `allowProviders:["opencode"]`), así que nada externo puede reescribirlo. El
supuesto timeout no existe: el fallo real era una aserción que esperaba un cooldown donde el diseño
correcto aprende un techo en `cache/token-limits.json`. La prueba comprueba ese techo y el e2e entero
tarda 42 s.

**Dos carreras cerradas.** `onTooLarge` fija `decision = { retry: false }` antes del primer `await`
(y el camino de contexto restaura la decisión de opencode), de modo que un failover interrumpido no
puede resucitar el reintento largo del proveedor. Y la asignación de subagentes, que es opcional, ya
no retiene el registro de los hooks de sesión: se hace en `backgroundJob`.

**El antibucles queda activo por defecto sólo en Adaptive**, porque es el modo que puede recuperar
cambiando de modelo: `loops.enabled` vale `"adaptive"` por defecto, `false` es opt-out y `true`
conserva el comportamiento global. El modo se sigue en cada petición (también tras un failover), el
detector no hashea nada fuera de ese modo, y una intervención nunca se duplica en paralelo. Lo verifica
el nuevo `scripts/e2e-loops.sh`, hermético: cuatro llamadas idénticas al primer modelo, y la petición
que sigue ya lleva el aviso **y va al otro modelo**, que ejecuta una herramienta distinta y termina con
`RECOVERED`. Ninguna petición vuelve al modelo atascado.

**La compactación también respeta la privacidad.** Si el proveedor elegido está prohibido por la
política del proyecto, el router no pide la compactación y el hook `compaction` entrega un resumen
construido en memoria (`localSummary`), así que la conversación no sale hacia ese proveedor. Además,
un modelo suspendido o deshabilitado no se elige aunque el ranking lo nombre, los subagentes de un
proyecto privado sólo reciben proveedores permitidos y una prueba recorre todos los archivos que el
router escribe para comprobar que ninguno conserva prompt, comando ni salida de herramienta.

Resultado: **207 pruebas y los cinco e2e simulados en verde**, `npx tsc` limpio, sin tocar las
instalaciones estable ni experimental y sin consumir cuota real.