#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static int failure(const char *operation) {
    perror(operation);
    return 90;
}

static int exit_code(int status) {
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int has_env(const char *name) {
    const char *value = getenv(name);
    return value && *value;
}

static int launch(char **argv, const char *entry, int argc, const sigset_t *mask) {
    char location[PATH_MAX];
    ssize_t size = readlink("/proc/self/exe", location, sizeof(location));
    if (size < 0 || size == sizeof(location)) return failure("launcher path");
    location[size] = 0;
    for (int i = 0; i < 2; i++) {
        char *slash = strrchr(location, '/');
        if (!slash) return 90;
        *slash = 0;
    }
    if (chdir(location) < 0) return failure("package root");
    if (sigprocmask(SIG_SETMASK, mask, NULL) < 0) return failure("signal mask");
    if (unsetenv("NODE_OPTIONS") || unsetenv("NODE_PATH")) return failure("environment");
    if (!strcmp(argv[1], "--browser-electron")) {
        if (!has_env("LC_ALL") && !has_env("LC_CTYPE") && !has_env("LANG")
            && setenv("LANG", "C.UTF-8", 1)) return failure("default UTF-8 locale");
        if (unsetenv("ELECTRON_RUN_AS_NODE")) return failure("environment");
    } else if (setenv("ELECTRON_RUN_AS_NODE", "1", 1)) return failure("environment");
    char *args[10] = { "runtime/electron", (char *)entry };
    int first = (!strcmp(argv[1], "--reverse-https") || !strcmp(argv[1], "--reverse-app")
        || !strcmp(argv[1], "--serve-reports-https")) ? 1 : 2;
    for (int i = first; i < argc; i++) args[i + 2 - first] = argv[i];
    if (syscall(SYS_close_range, 3U, ~0U, 0) != 0) return failure("close inherited descriptors");
    execv(args[0], args);
    return failure("runtime/electron");
}

static int drain(void) {
    for (;;) {
        pid_t reaped;
        do { reaped = waitpid(-1, NULL, WNOHANG); } while (reaped > 0);
        if (reaped < 0) {
            if (errno == EINTR) continue;
            return errno == ECHILD ? 0 : failure("reap children");
        }
        FILE *children = fopen("/proc/thread-self/children", "r");
        if (!children) return failure("list child processes");
        int pid;
        while (fscanf(children, "%d", &pid) == 1) {
            if (pid > 0 && kill(pid, SIGKILL) < 0 && errno != ESRCH) {
                fclose(children);
                return failure("terminate child");
            }
        }
        fclose(children);
        usleep(10000);
    }
}

static int supervise(int parent, char **argv, const char *entry, int argc) {
    if (setsid() < 0 || prctl(PR_SET_CHILD_SUBREAPER, 1) < 0) return failure("isolate supervisor");
    if (access("/proc/thread-self/children", R_OK) < 0) return failure("child process list");
    sigset_t events, original;
    sigemptyset(&events);
    sigaddset(&events, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &events, &original) < 0) return failure("signal mask");
    int signals = signalfd(-1, &events, SFD_CLOEXEC);
    if (signals < 0) return failure("child notification");
    struct pollfd watches[] = { {parent, POLLIN, 0}, {signals, POLLIN, 0} };
    if (poll(watches, 1, 0) != 0) return 90;
    pid_t worker = fork();
    if (worker < 0) return failure("fork worker");
    if (!worker) _exit(launch(argv, entry, argc, &original));
    close(STDIN_FILENO);
    int camoufox = !strcmp(argv[1], "--browser");
    if (!camoufox) close(STDOUT_FILENO);
    int code = 90;
    for (;;) {
        if (poll(watches, 2, -1) < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (watches[0].revents || !(watches[1].revents & POLLIN)) break;
        struct signalfd_siginfo event;
        if (read(signals, &event, sizeof(event)) != sizeof(event)) break;
        int status;
        pid_t pid;
        while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {
            if (pid == worker) {
                code = exit_code(status);
                goto finished;
            }
        }
    }
finished:
    if (drain() != 0) return 91;
    if (camoufox) {
        static const char receipt[] = "WB_TREE_EXITED\n";
        if (write(STDOUT_FILENO, receipt, sizeof(receipt) - 1) != sizeof(receipt) - 1) return 90;
    }
    return code;
}

int main(int argc, char **argv) {
    if (argc < 2) return 64;
    const char *entry = NULL;
    if (!strcmp(argv[1], "--mcp")) entry = "app/mcp.cjs";
    if (!strcmp(argv[1], "--browser")) entry = "app/companion-camoufox.cjs";
    if (!strcmp(argv[1], "--browser-electron")) entry = "app/companion.cjs";
    if (!strcmp(argv[1], "--setup-camoufox")) entry = "app/setup.cjs";
    if (!strcmp(argv[1], "--reverse-http") || !strcmp(argv[1], "--local-http-proxy")) {
        if (argc != 4 && argc != 5) return 64;
        entry = "app/capture.cjs";
    } else if (!strcmp(argv[1], "--reverse-https")) {
        if (argc != 7 && argc != 8) return 64;
        entry = "app/capture.cjs";
    } else if (!strcmp(argv[1], "--reverse-app")) {
        if (argc != 3 && argc != 4) return 64;
        entry = "app/capture.cjs";
    } else if (!strcmp(argv[1], "--serve-reports")) {
        if (argc != 3) return 64;
        entry = "app/report-service.cjs";
    } else if (!strcmp(argv[1], "--serve-reports-https")) {
        if (argc != 6 && argc != 7) return 64;
        entry = "app/report-service.cjs";
    } else if (!strcmp(argv[1], "--archive")) {
        if (argc != 5) return 64;
        entry = "app/archive.cjs";
    } else if (argc > (!strcmp(argv[1], "--setup-camoufox") ? 6 : 2)) return 64;
    if (!entry) return 64;
    if (argc == 7 && !strcmp(argv[1], "--serve-reports-https") && !strcmp(argv[6], "--standalone")) {
        for (int fd = STDIN_FILENO; fd <= STDERR_FILENO; fd++) {
            if (fcntl(fd, F_GETFD) < 0 && (errno != EBADF || open("/dev/null", fd == STDIN_FILENO ? O_RDONLY : O_WRONLY) < 0))
                return failure("open standalone stream");
        }
    }
    if (signal(SIGCHLD, SIG_DFL) == SIG_ERR) return failure("child signal disposition");
    int parent = syscall(SYS_pidfd_open, getpid(), 0);
    if (parent < 0) return failure("launcher pidfd");
    pid_t supervisor = fork();
    if (!supervisor) _exit(supervise(parent, argv, entry, argc));
    if (supervisor < 0) return failure("fork supervisor");
    close(parent);
    int status;
    while (waitpid(supervisor, &status, 0) < 0) {
        if (errno != EINTR) return failure("wait supervisor");
    }
    return exit_code(status);
}
