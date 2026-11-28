# INFORME FINAL — opencode-free-router (copia de desarrollo)

- **Copia de trabajo:** `/mnt/d/Proyectos/Programas/free-router-dev.iRSGkH`
- **Instalación estable (intacta):** `/mnt/d/Proyectos/Programas/opencode-free-router-runtime`
- **Base de partida:** commit `94b3cc8` del repo local creado para esta trabajo
  (`git log --oneline`). opencode del host: **v2.4.2**; SDK de plugin usado para tipos:
  `@opencode/plugin` **2.0.32**.
- **Estado:** las 7 etapas de mejora están implementadas y probadas. **La versión nueva NO se ha
  instalado sobre la estable** (ver "Instalación" más abajo).

---

## 1. Resumen de las mejoras

### 1.1 Administración inteligente de tokens (etapa 1)

- **Ventana real por modelo.** `decodeModel` lee `limit.input` y `limit.output` del catálogo de
  opencode. La ventana que usa el router es `min(limit.input, limit.context)`, el mismo número con el
  que opencode planifica su compactación. Antes sólo se leía `limit.context`.
- **Tamaño real de la sesión.** `src/tokens.mts` mide la conversación a partir de los tokens que
  opencode registró para su última petición (`input + cache.read + cache.write + output`, porque lo
  que genera el modelo permanece en la conversación). Sin datos reales (sesión nueva o sin
  respuestas) estima por caracteres: 4 por token, redondeo hacia arriba y un 15 % de margen.
- **Filtro de encaje.** Un modelo que no puede contener la sesión no es candidato
  (`contextHeadroom`, 85 % por defecto). Si ninguno cabe, el router compacta y elige la ventana más
  grande; si ni siquiera una sesión compactada cabe, la petición falla de inmediato con un mensaje
  claro en `router.log`.
- **Límites aprendidos.** Un error del proveedor se lee como cifras
  (`src/lib.mts: parseTokenLimit`). El caso que motivó este trabajo —
  `Request too large for model ... on tokens per minute (TPM): Limit 7000, Requested 46886` — se
  convierte en un techo de 7000 tokens por petición para ese modelo, guardado en
  `cache/token-limits.json` (una entrada por modelo, 7 días, máximo 200). Ese modelo no vuelve a
  recibir una petición de ese tamaño: no se reintenta lo que nunca va a entrar.
- **Nueva decisión de fallo `tooLarge`** en `classifyFailure`: no es un modelo roto, es una petición
  demasiado grande. La política por tipo:
  - *ventana del modelo demasiado pequeña* → cambiar a un modelo con sitio; si no hay ninguno, se
    deja la recuperación nativa de opencode (compactar y reintentar una vez), para no compactar dos
    veces.
  - *cuota por minuto (TPM/TPD)* → se compacta para el siguiente turno y la petición **no** se
    repite, porque ningún reintento puede entrar en el límite por minuto.

### 1.2 Compactación inteligente (etapa 2)

- Se usa la **compactación nativa** de opencode (`ctx.session.compact`), no un resumen propio: cuesta
  una petición y opencode ya sabe hacerlo.
- Se pide como máximo una vez por sesión cada `compact.cooldownMinutes` (5 por defecto) y sólo cuando
  el router puede hacer algo con ella (ningún modelo libre cabe).
- `templates/free.jsonc` declara `compaction` con resumen **local** (`summary`, no `native`): un
  checkpoint cifrado de un proveedor no se puede usar con otro, y este router mueve las sesiones entre
  proveedores libres.
- El trabajo largo continúa tras un cambio de proveedor: el router mide la sesión, elige un modelo con
  ventana suficiente y, si hace falta, compacta antes de enviar.

### 1.3 Orquestación multiagente (etapa 3)

- `src/agents.mts` da a **cada subagente sin modelo propio** uno de los modelos libres del router,
  mejor candidato primero y **de otro proveedor mientras haya candidatos** (`agents.spreadProviders`,
  `agents.maxPerProvider`): los hijos paralelos no comparten una sola cuota.
- Nunca se toca un agente que ya tiene modelo, ni un agente primario, ni un agente `all` (darvia el
  modelo de sesión quitaría el enrutado al usuario).
- Una **sesión hija que corre un modelo libre del router** sí se mantiene viva (failover incluido),
  porque fue el router quien le dio ese modelo; una sesión propia del usuario sin padre sigue siendo
  intocable.
- Profundidad de subagentes: `free.jsonc` fija `experimental.subagent_depth` en 1 (el valor por
  defecto de opencode), es decir, sin recursión.
- El agente principal sigue siendo quien integra: el router no crea agentes ni cambia permisos.

### 1.4 Adaptive mejorado (etapa 4)

- `classifyTask` ahora recibe **señales de la sesión**, no sólo el último mensaje: tamaño en tokens,
  número de mensajes, fallos sufridos en la ejecución, pasos dados y la dificultad anterior. Una tarea
  que ya falló no vuelve a ser "simple", y una sesión compleja no baja de categoría a mitad de camino.
- Especialidades: `coding`, `algorithms`, `security`, `design`, `research`, `review`, `docs`,
  `general`, con la más específica primero (una pregunta de seguridad sigue siendo de seguridad aunque
  hable de código). Devuelve también `confidence`, para que el router sepa cuándo la clasificación es
  una suposición.
- Selección: calidad + velocidad + fiabilidad, **más la ventana real y la disponibilidad** (los modelos
  en cooldown quedan fuera). Histéresis de 0.04: un modelo sólo un poco mejor no reemplaza al que la
  sesión ya usa. Se conservan los cinco modos: `free/auto`, `free/nix`, `free/quality`,
  `free/efficient`, `free/adaptive` (ahora también declarados en la plantilla).

### 1.5 Estadísticas (etapa 5)

- `performance.jsonl` separa **el tiempo del modelo** (de la petición enviada a la respuesta recibida,
  medido con los hooks `http.request`/`http.response`, sólo peticiones del bucle del agente) del
  **tiempo de las herramientas** (el resto del turno). Un modelo rápido enterrado en herramientas
  lentas ya no parece lento.
- Registra resultado por tipo: `success`, `failure`, `quota`, `interrupted`, `toobig`, y etiqueta
  dificultad y especialidad del trabajo.
- Un turno interrumpido no es un fallo; una respuesta técnicamente correcta no cuenta como prueba de
  calidad (no hay señal de contenido, sólo de funcionamiento).
- Rotación a 1 MiB, ventana de 7 días, y **sólo números**: nunca un prompt, nunca una respuesta,
  nunca una credencial.

### 1.6 Recuperación y estabilidad (etapa 6)

- El failover validado con proveedores simulados (HTTP 429/5xx, streams cortados) se mantiene: las 35
  pruebas originales del plugin siguen pasando, con las expectations actualizadas sólo donde la
  política cambió a propósito.
- Con todos los modelos elegibles en cooldown **no se usa ninguno** (`allCooling: "fail"`, por defecto);
  `allCooling: "wait"` permite esperar al que se libera primero, como opción explícita.
- Sesiones hijas, sesiones borradas y sesiones ilegibles se tratan sin romper el bucle de eventos; cada
  fallo de hook se registra y se descarta.
- Compactación con cuenta atrás por sesión, presupuesto de cambios por turno (`maxSwitchesPerTurn`),
  serialización de reintentos con espera máxima de 30 s (existente, conservado).
- El e2e nuevo `scripts/e2e-token-limits.sh` cubre límites de tokens sin tocar la red.

### 1.7 Privacidad y seguridad (etapa 7)

- `projects`: restricciones por proyecto, por directorio (un directorio padre cubre a sus hijos) o por
  `project:<id>`, con `excludeProviders`, `allowProviders` y `minContext`.
- `allowProviders`: la forma estricta para código privado — sólo esos proveedores pueden usarse.
- Nunca se selecciona un modelo de pago: `isEligible` exige que el proveedor esté en el allowlist
  libre y que el precio real sea cero en todos sus tramos; la comprobación se repite contra el catálogo
  en vivo en cada elección.
- No se leen, copian, registran ni transmiten credenciales: `cache/candidates.json` sigue quitando
  cabeceras, cuerpos y ajustes de proveedor, y los hooks HTTP sólo miden tiempos.

---

## 2. Comparación entre la versión estable y la nueva

| Aspecto | Estable (0.1.8 + ajustes del fork) | Nueva (esta copia) |
|---|---|---|
| Ventana de contexto | sólo `limit.context` | `min(limit.input, limit.context)`, filtro de encaje por sesión |
| Tamaño de sesión | no se medía | tokens reales de opencode o estimación conservadora |
| Límites del proveedor | se descubrían fallando (p. ej. Groq 7.000 TPM) | se aprenden y se recuerdan 7 días por modelo |
| Petición demasiado grande | `request too large` → failover inmediato siempre | failover sólo si otro modelo cabe; si no, compactación nativa o recuperación propia de opencode |
| Compactación | sólo la automática de opencode | la nativa, pedida por el router cuando ningún modelo cabe (con enfriamiento por sesión) |
| Subagentes | heredan el modelo del padre (misma cuota) | modelo propio por rol, repartido entre proveedores |
| Clasificación de tarea | último mensaje, palabras clave | mensaje + tamaño, turnos, fallos y dificultad previa; especialidades y confianza |
| Métricas | éxito/fallo/cuota + duración del turno | éxito/fallo/cuota/interrumpido/demasiado grande + tiempo de inferencia frente a herramientas + dificultad y especialidad |
| Archivo de métricas | crecía sin límite | rota a 1 MiB, ventana de 7 días |
| Proveedores por proyecto | no existía | `projects` y `allowProviders` |
| Todos enfriando | fallo cerrado | fallo cerrado por defecto, espera opcional |
| Instalación | faltaban 3 módulos: una instalación nueva no cargaba | `install.sh`/`uninstall.sh` copian y borran los 6 módulos |
| Tipos | `npm run check` fallaba con 12 errores | `npx tsc` limpio |
| Pruebas | 81 | **125** |

---

## 3. Arquitectura

```
src/
  lib.mts        tipos y helpers puros: config, estado, elegibilidad, clasificación de fallos,
                 parseTokenLimit, políticas por proyecto, orden y selección de candidatos
  tokens.mts     estimación de contexto, ventana real de un modelo, límites aprendidos, veredicto
                 de encaje   (nuevo)
  adaptive.mts   clasificación de dificultad/especialidad desde mensaje + señales de sesión
  scoring.mts    puntuación dinámica (calidad/velocidad/fiabilidad + histéresis sticky)
  agents.mts     asignación de modelos a subagentes   (nuevo)
  performance.mts métricas por modelo (inferencia vs herramientas, por dificultad)
  rank.mts       ranker CLI
  plugin/index.ts  el plugin: hooks prompt/retry/context/http.request/http.response,
                   tamaños de sesión, compactación, elección, failover, subagentes
```

Flujo de una petición:

1. `prompt hook` → mide la sesión (`session.context`) → clasifica la tarea (modo adaptive) →
   `choose()` filtra por ventana y cooldown, ordena por el modo y respeta la histéresis → si nada
   cabe, pide compactación nativa y reintenta con el tamaño asumido → cambia el modelo de la sesión.
2. `http.request`/`http.response` → mide el tiempo propio del modelo.
3. `retry hook` → clasifica el fallo → `failover` (cuota/auth/remoción/rate/server) o `tooLarge`
   (no cabe: cambiar de modelo, o compactar y no repetir) o `wait` (dejar el reintento de opencode).
4. `session.execution.*` → registra métricas separando inferencia y herramientas.
5. `setup` + temporizador → refresca ranking y la asignación de modelos de subagentes.

Estado en disco: `state.json` (modelo por sesión, cooldowns), `ranking.json`,
`cache/token-limits.json`, `performance.jsonl`, `router.log`, `cache/candidates.json`.

---

## 4. Resultados de las pruebas

### Unitarias y de tipo

| Comando | Resultado |
|---|---|
| `node --test test/*.test.ts` (línea base del fork) | 81 pruebas, 0 fallos |
| `node --test test/*.test.ts` (esta versión) | **126 pruebas, 0 fallos** |
| `npx tsc` (TypeScript 7, `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`) | **sin errores** — la línea base tenía 12, todos en código del fork |
| `npm run lint:sh` | **no ejecutado**: `shellcheck` no está instalado en este entorno (los scripts pasan `sh -n`) |

Reparto de las 45 pruebas nuevas: `tokens.test.ts` (9), `agents.test.ts` (4), `adaptive.test.ts` (7),
`performance.test.ts` (5), y 20 en `test/plugin.test.ts` (tamaño de sesión y compactación, límites
aprendidos, subagentes, políticas de proyecto, tiempo de inferencia frente a herramientas, estabilidad
y privacidad). Además, una prueba nueva comprueba que **cada módulo que importa el plugin se copia en
`install.sh`, se borra en `uninstall.sh` y se copia en los dos e2e**: esa comprobación existía sólo
porque un módulo faltante rompía la instalación.

### End-to-end

| Script | Resultado |
|---|---|
| `./scripts/e2e-token-limits.sh` (nuevo, proveedores simulados) | **PASS** — `ok token limit: opencode/seaglass-alpha-free -> opencode/tidepool-alpha-free (retried in the same run)`, `ok refused: … on cooldown and the session moved on`, `ok sticky: …`, `ok fail fast: exit 1 with no eligible model` |
| `./scripts/e2e-failover.sh` (existente, opencode real + Zen) | **no ejecutado**: consume cuota real de Zen |

### Pruebas que fallaron y por qué

- La versión anterior del e2e con proveedores simulados fallaba porque opencode 2.4.2 no materializa
  un proveedor declarado en la config cuyo paquete npm no está instalado. Se resolvió apuntando el
  proveedor integrado `opencode` a un endpoint local y restringiendo `freeTier` a ese proveedor, de
  modo que ninguna petición sale del equipo. Queda documentado en PROGRESO.md.
- La expectativa de `decodeModel` en `test/lib.test.ts` cambió a propósito: ahora también lee
  `limit.input` y `limit.output`, que la fixture real trae. La comprobación equivalente (el contexto)
  se conserva.
- La prueba "un padre borrado no es el modelo de nadie" cambió a propósito: una sesión hija que corre
  un modelo libre del router ahora sí se mantiene viva (failover incluido), porque fue el router quien
  le dio ese modelo. La comprobación equivalente — una sesión propia del usuario sin padre queda
  intacta — está en la prueba anterior.

---

## 5. Riesgos y limitaciones

- **Estimación sin datos reales.** Una sesión nueva no tiene tokens registrados: se estima por
  caracteres. Puede sobreestimar (compactación anticipada) o subestimar (fallo del proveedor que
  abre el camino al límite aprendido).
- **La compactación se aplica en el siguiente límite de paso** de opencode: la petición en vuelo
  todavía lleva el contexto completo. Por eso, tras compactar, se elige la ventana más grande
  disponible.
- **Un límite aprendido es un techo por petición, no una cuota real.** Un TPM puede ser más alto en
  otro momento; el router es conservador a propósito.
- **Políticas por proyecto** se resuelven con el proyecto donde se carga el router
  (`ctx.location.project`), que es como ejecuta `opencode-free` (un servidor privado por directorio).
  Una sesión de otro proyecto en el mismo proceso usa la política de éste.
- **La asignación de subagentes es global**, no por sesión: reparte proveedores entre roles, no por
  conversación. Una sesión hija conserva el modelo que se le asignó salvo que falle.
- **No hay señal de calidad.** Las métricas miden funcionamiento, no bondad de la respuesta; la
  calidad sigue viniendo del ranking de benchmarks.
- **`npm run lint:sh` no se ha podido ejecutar**: `shellcheck` no está instalado en este entorno. Los
  scripts pasan `sh -n` (sintaxis) y el e2e se ejecuta de verdad.
- **No se ha probado contra la instalación estable.** El e2e nuevo usa únicamente proveedores
  simulados (ninguna petición de IA sale del equipo) y pasa; el e2e antiguo
  (`e2e-failover.sh`) necesita red y modelos reales de Zen, así que no se ejecutó.
- **El e2e simulado tarda unos seis minutos**, porque su primera ejecución refresca el ranking y
  descarga los leaderboards de LMArena. No realiza peticiones de IA, pero sí esa descarga.

---

## 6. Funciones pendientes

- Cuotas diarias por proveedor con datos reales: `ctx.session.stats({from,to})` da el consumo real
  por modelo y está declarado en el contexto del router, pero todavía no se usa para decidir (haría
  falta una tabla de cuotas por proveedor, que hoy no existe en el catálogo).
- Elección por especialidad con datos propios: hoy la especialidad etiqueta y ordena el registro, no
  reordena candidatos (no hay benchmarks por especialidad para modelos libres).
- Reintento de compacción cuando la compactación nativa no cabe (opencode ya reintenta con una
  petición más pequeña; el router podría podar antes).
- Reejecutar `npm run lint:sh` con shellcheck instalado y `npm run test:coverage`.
- Probar el plugin dentro de opencode con subagentes reales (el e2e con proveedores simulados cubre
  la ruta de tokens; la de subagentes está cubierta por pruebas unitarias).

---

## 7. Instalación de la nueva versión

**No está instalada.** Para instalarla, sobre una copia de seguridad previa de la estable:

```sh
# 1. Copia de seguridad de la instalación estable (recomendado)
cp -a /mnt/d/Proyectos/Programas/opencode-free-router-runtime \
      /mnt/d/Proyectos/Programas/opencode-free-router-runtime.backup-$(date +%Y%m%d-%H%M%S)

# 2. Instalar desde la copia de desarrollo
cd /mnt/d/Proyectos/Programas/free-router-dev.iRSGkH
./scripts/install.sh            # añade --bb si usas el agente de bb
```

`install.sh`:

- copia los seis módulos de `src/` al directorio de instalación (por defecto
  `~/.config/opencode/free-router`, o el que indique `--dir`);
- **no sobrescribe** `free.jsonc`, `config.json`, `pins.json`, `providers.env`, `ranker.env`,
  `ranking.json` ni `state.json`;
- sólo reescribe la entrada `plugin` → `plugins` de un `free.jsonc` antiguo.

Después de instalar, conviene:

```sh
node <dir>/rank.mts --status      # ver la ranking y los cooldowns
opencode-free run "..."           # probar
```

Nuevas claves de `config.json` (todas opcionales, fusionan con los valores por defecto):
`contextHeadroom`, `learnLimits`, `compact`, `agents`, `projects`, `allowProviders`, `allCooling`,
`cooldownMinutes.context`. `templates/config.example.json` está sincronizado con los defaults (hay
una prueba que lo comprueba).

## 8. Restauración de la versión anterior

Opción A — desde la copia de seguridad del directorio de instalación:

```sh
./scripts/uninstall.sh            # quita el código y el wrapper, conserva tus archivos
cp -a <copia-de-seguridad>/. /mnt/d/Proyectos/Programas/opencode-free-router-runtime/
```

Opción B — desde el repo del fork (`git checkout` de la versión anterior):
`/mnt/d/Proyectos/Programas/opencode-free-router` conserva el historial; la versión estable
corresponde al último commit antes de este trabajo (`91bb4a3` o el que marque `git log`).

Opción C — desde esta copia de desarrollo. El estado inicial está en el commit `94b3cc8` y cada
etapa tiene el suyo, así que se puede volver a cualquiera:

```sh
git checkout 94b3cc8 -- src test templates scripts   # estado inicial del fork
git checkout dd5c9cd -- src test templates scripts   # tras las etapas 1-2
git log --oneline                                    # todas las etapas
```

Si algo quedara a medias, basta con reinstalar la versión anterior: ninguna mejora nueva escribe en
sitios que la anterior no conozca salvo `cache/token-limits.json`, que se puede borrar sin más.