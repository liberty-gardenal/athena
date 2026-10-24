// Shim C sobre o libghostty. Existe para o Rust não precisar reproduzir a ABI
// das structs grandes passadas por valor (ghostty_action_s, etc.) — fazê-lo à
// mão é frágil. O shim inclui o ghostty.h real (ABI garantida pelo compilador
// C) e expõe uma API mínima e estável, suficiente para embutir uma surface
// numa NSView.
//
// Convenção de nomes: tudo prefixado `athena_ghostty_`.
#ifndef ATHENA_GHOSTTY_SHIM_H
#define ATHENA_GHOSTTY_SHIM_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

// Handle opaco de uma surface (na prática um ghostty_surface_t).
typedef void *athena_surface_t;

// Garante que o app global do Ghostty existe (init + config + app_new com os
// callbacks de runtime). Idempotente. Retorna true se o app está pronto.
// Deve ser chamado na main thread.
bool athena_ghostty_ensure_app(void);

// Cria a surface DENTRO de uma NSView própria (que recebe input) anexada como
// subview de `superview` (a content view da NSWindow do Tauri). `command`
// (NULL = shell padrão) e `cwd` (NULL = padrão) configuram o processo que o
// Ghostty spawna no backend EXEC. Retorna NULL em falha. Main thread.
athena_surface_t athena_ghostty_surface_new(void *superview,
                                            const char *cwd,
                                            const char *command,
                                            double scale_factor);

// Posiciona a NSView da surface (coordenadas AppKit, origem inferior-esquerda).
void athena_ghostty_surface_set_frame(athena_surface_t surface,
                                      double x, double y,
                                      double w, double h);

// Mostra/esconde a NSView da surface (ex.: ocultar sob um modal).
void athena_ghostty_surface_set_hidden(athena_surface_t surface, bool hidden);

// Ajusta tamanho (em PIXELS de dispositivo) e escala de conteúdo da surface.
void athena_ghostty_surface_set_size(athena_surface_t surface,
                                     unsigned int width_px,
                                     unsigned int height_px);
void athena_ghostty_surface_set_content_scale(athena_surface_t surface,
                                              double x,
                                              double y);

// Foco e desenho (chamado pelo tick/displaylink).
void athena_ghostty_surface_set_focus(athena_surface_t surface, bool focused);
void athena_ghostty_surface_draw(athena_surface_t surface);

// true quando o processo do terminal já terminou (shell/agente saiu). O app
// consulta por polling para fechar o pane e reajustar o layout.
bool athena_ghostty_surface_process_exited(athena_surface_t surface);

// Libera a surface.
void athena_ghostty_surface_free(athena_surface_t surface);

// Avança o event loop do app (deve ser chamado quando o wakeup dispara e/ou
// periodicamente). Main thread.
void athena_ghostty_app_tick(void);

// Libera TODAS as surfaces vivas (limpeza de órfãs no boot/reload). Main thread.
void athena_ghostty_kill_all(void);

// --- Helpers de teste/automação --------------------------------------------
// Envia texto pro terminal (como se fosse digitado). Use "\r" para Enter.
void athena_ghostty_surface_send_text(athena_surface_t surface,
                                      const char *utf8,
                                      size_t len);

// Lê todo o conteúdo visível da tela (viewport) como UTF-8. Copia até
// `cap` bytes em `out` (NUL-terminado) e retorna o nº de bytes escritos.
// Retorna 0 se não houver nada/erro. Usado pelos testes funcionais.
size_t athena_ghostty_surface_read_screen(athena_surface_t surface,
                                          char *out,
                                          size_t cap);

// Nº acumulado de draws emitidos (instrumentação p/ o teste de render
// contínuo, #2). Cresce com o display link e com draws explícitos.
unsigned long long athena_ghostty_draw_count(void);

// Teste do caminho REAL de digitação: cria um NSEvent keyDown com os
// `characters` dados e o despacha ao keyDown: da view (passa por
// interpretKeyEvents -> insertText -> envio ao surface). `keycode` é o virtual
// keycode (0 = 'a'). Retorna false se não achou a view. Usado pra reproduzir,
// sem teclado físico, exatamente o que acontece quando o usuário digita.
bool athena_ghostty_test_type_key(athena_surface_t surface,
                                  const char *characters,
                                  unsigned short keycode);

// Após um test_type_key, retorna o texto que foi enviado à surface (UTF-8, ""
// se nenhum) e se a tecla ficou "composing" (acento morto pendente). Permite ao
// teste headless provar a composição de dead-keys sem ler o grid.
const char *athena_ghostty_test_last_key_text(void);
bool athena_ghostty_test_last_key_composing(void);

// Teste de IME/dead-key (#3): exercita o caminho NSTextInputClient da NSView da
// surface como o macOS faria numa composição — setMarkedText(marked) e depois
// insertText(final). Prova que a composição é encaminhada ao Ghostty. Retorna
// false se não achou a view. `marked`/`final` em UTF-8.
bool athena_ghostty_test_ime_compose(athena_surface_t surface,
                                     const char *marked,
                                     const char *final);

#ifdef __cplusplus
}
#endif

#endif // ATHENA_GHOSTTY_SHIM_H
