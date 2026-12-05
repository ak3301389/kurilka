; ===========================================================================
; Kurilka — кастомный скрипт NSIS-установщика.
;
; electron-builder подключает этот файл автоматически (build.nsis.include)
; и вставляет его в начало installer.nsi, поэтому здесь можно переопределять
; макросы установщика (customInit, customCheckAppRunning, customInstall …).
;
; Что здесь есть:
;   1. Подробный лог установки/обновления с таймстампами в
;        $TEMP\kurilka-install.log         (основной)
;        $APPDATA\kurilka\install.log      (дубль, рядом с update.log приложения)
;      Пишутся шаг инициализации, параметры запуска, результат проверки
;      запущенного приложения и его завершения, финал установки/удаления.
;
;   2. Строгая проверка «приложение уже запущено» (customCheckAppRunning):
;      ищем ТОЛЬКО реальный процесс Kurilka.exe через tasklist + find.
;      Стандартная проверка electron-builder ищет окно по заголовку
;      (FindWindow / PowerShell по пути) и иногда принимала за приложение
;      окно самого установщика («Установка Kurilka») либо уже завершённый
;      процесс. Здесь такого ложного срабатывания нет: фильтр tasklist
;      сравнивает только имя образа процесса.
;
;   3. Настоящая причина «Не удалось закрыть Kurilka» при закрытом приложении:
;      в 1.0.6 и раньше в установку попадали Gradle-артефакты Capacitor с
;      путями до 252 символов. Старый деинсталлятор при обновлении не удаляет
;      файлы, а переносит их в $PLUGINSDIR\old-install\… — там путь превышает
;      MAX_PATH, Rename падает, деинсталлятор возвращает 2, установщик после
;      5 попыток показывает $(appCannotBeClosed) («Не удалось закрыть
;      Kurilka»). Теперь customCheckAppRunning перед удалением старой версии
;      вычищает этот каталог (KURILKA_PURGE_LEGACY_UNPACKED), а код возврата
;      деинсталлятора только логируется (customUnInstallCheck) — установка
;      продолжается вместо модального окна/зависания в /S.
;
;   4. Из сборки исключены @capacitor/* (см. build.files в package.json):
;      для Windows-версии они не нужны, а именно они и создавали длинные пути.
; ===========================================================================

!ifndef KURILKA_INSTALLER_NSH
!define KURILKA_INSTALLER_NSH

!include "LogicLib.nsh"
!include "FileFunc.nsh"
; getProcessInfo нужен, чтобы понять, кем запущен установщик (см. KURILKA_KILL_APP)
!include "getProcessInfo.nsh"

; Имя процесса приложения. Строго фиксировано: APP_EXECUTABLE_FILENAME
; (common.nsh) на момент подключения этого файла ещё не определён, а для
; tasklist нужно ровно то имя, с которым собирается Kurilka.exe.
!define KURILKA_APP_EXE "Kurilka.exe"

!define KURILKA_LOG_TEMP "$TEMP\kurilka-install.log"
; $APPDATA\kurilka — это app.getPath('userData') приложения (package.json name=kurilka),
; там же main.js пишет update.log: оба лога лежат в одном месте.
!define KURILKA_LOG_USER_DIR "$APPDATA\kurilka"
!define KURILKA_LOG_USER "$APPDATA\kurilka\install.log"

; ---------------------------------------------------------------------------
; Дописывает строку $R9 в файл $R8 (UTF-16LE, BOM — только при создании файла).
; Регистры $R6/$R7 сохраняются.
; ---------------------------------------------------------------------------
!macro KURILKA_FILE_APPEND
  Push $R6
  Push $R7

  StrCpy $R7 ""
  ${IfNot} ${FileExists} "$R8"
    StrCpy $R7 "bom"
  ${EndIf}

  ClearErrors
  FileOpen $R6 "$R8" a
  ${IfNot} ${Errors}
    ; NSIS сам в конец не встаёт: без FileSeek запись UTF-16LE начинается с
    ; нулевого смещения и каждый раз затирает предыдущее содержимое лога.
    FileSeek $R6 0 END
    ${If} $R7 == "bom"
      FileWriteUTF16LE /BOM $R6 "$R9$\r$\n"
    ${Else}
      FileWriteUTF16LE $R6 "$R9$\r$\n"
    ${EndIf}
    FileClose $R6
  ${EndIf}

  Pop $R7
  Pop $R6
!macroend

; ---------------------------------------------------------------------------
; Строка лога с таймстампом: «[05.12.2026 10:32:07] текст».
; Пишется сразу в оба файла. Регистры $0-$6, $R8, $R9 сохраняются.
; ---------------------------------------------------------------------------
!macro KURILKA_LOG _TEXT
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $R7
  Push $R8
  Push $R9

  ; ВАЖНО: ${_TEXT} разворачивается ДО ${GetTime}. GetTime пишет в $0..$6,
  ; поэтому если собрать строку после него, все $0/$1/… из текста сообщения
  ; подменятся частями даты/времени.
  StrCpy $R9 "${_TEXT}"

  ; ${GetTime} "" "L" -> $0=день, $1=месяц, $2=год, $3=день недели,
  ;                     $4=часы, $5=минуты, $6=секунды
  ${GetTime} "" "L" $0 $1 $2 $3 $4 $5 $6

  ; часы GetTime не дополняет нулём (09 -> 9) — правим вручную
  StrLen $R7 $4
  ${If} $R7 == 1
    StrCpy $4 "0$4"
  ${EndIf}

  StrCpy $R9 "[$0.$1.$2 $4:$5:$6] $R9"

  StrCpy $R8 "${KURILKA_LOG_TEMP}"
  !insertmacro KURILKA_FILE_APPEND

  CreateDirectory "${KURILKA_LOG_USER_DIR}"
  StrCpy $R8 "${KURILKA_LOG_USER}"
  !insertmacro KURILKA_FILE_APPEND

  Pop $R9
  Pop $R8
  Pop $R7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; ---------------------------------------------------------------------------
; Проверка: запущен ли Kurilka.exe. В ${_OUT} кладётся "1" (запущен) или "0".
;
; tasklist с фильтром IMAGENAME eq сравнивает только имя образа процесса,
; поэтому окно установщика («Установка Kurilka»), Kurilka-Setup.exe и прочие
; окна/файлы с похожим заголовком за приложение больше не считаются.
; find.exe возвращает 0, если строка с Kurilka.exe в выводе есть.
; Регистры $0/$1 сохраняются.
; ---------------------------------------------------------------------------
!macro KURILKA_APP_RUNNING _OUT
  Push $0
  Push $1

  nsExec::ExecToStack '"$SYSDIR\cmd.exe" /C tasklist /NH /FI "IMAGENAME eq ${KURILKA_APP_EXE}" | "$SYSDIR\find.exe" /I "${KURILKA_APP_EXE}"'
  Pop $0 ; код возврата find.exe: 0 = процесс есть, 1 = процесса нет
  Pop $1 ; сам вывод tasklist — не нужен

  ${If} $0 == 0
    StrCpy ${_OUT} "1"
  ${Else}
    StrCpy ${_OUT} "0"
  ${EndIf}

  Pop $1
  Pop $0
!macroend

; ---------------------------------------------------------------------------
; Завершает Kurilka.exe.
;
; ${_ALLOW_TREE} = 1 — разрешено taskkill /T (закрыть и дочерние процессы).
; Во время автообновления установщик запущен САМИМ приложением, поэтому
; Kurilka.exe — его родитель и /T закрыл бы вместе с ним сам установщик.
; В этом случае /T не используется: /IM Kurilka.exe и так завершает все
; процессы приложения (main + renderer/gpu — один и тот же образ).
; Регистры $0-$5, $R1-$R6 сохраняются.
; ---------------------------------------------------------------------------
!macro KURILKA_KILL_APP _ALLOW_TREE
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6

  ; кто наш родитель: если Kurilka.exe — значит установщик запущен из приложения
  ${GetProcessInfo} 0 $R1 $R2 $R3 $R4 $R5   ; $R1=наш pid, $R2=pid родителя
  ${GetProcessInfo} $R2 $R1 $R2 $R3 $R4 $R5 ; $R4=имя процесса-родителя

  StrCpy $R6 ""
  ${If} ${_ALLOW_TREE} == 1
    StrCpy $R6 "/T"
    ${If} $R4 == "${KURILKA_APP_EXE}"
      StrCpy $R6 ""
      !insertmacro KURILKA_LOG "установщик запущен самим приложением (автообновление) — taskkill без /T, иначе закроется и установщик"
    ${EndIf}
  ${EndIf}

  !insertmacro KURILKA_LOG "taskkill /F /IM ${KURILKA_APP_EXE} $R6 (родитель установщика: [$R4])"

  ClearErrors
  nsExec::ExecToStack '"$SYSDIR\cmd.exe" /C taskkill /F /IM ${KURILKA_APP_EXE} $R6'
  Pop $1 ; код возврата taskkill
  Pop $2 ; вывод taskkill (OEM-кодировка, поэтому в лог не пишем)
  !insertmacro KURILKA_LOG "taskkill: код $1 (0 = процессы завершены, 128 = процесса не было)"

  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

; ---------------------------------------------------------------------------
; Чистка legacy-мусора перед удалением предыдущей версии.
;
; В сборках до 1.0.7 в установку попадали артефакты Gradle из
; node_modules\@capacitor\android\capacitor\{build,.gradle} — файлы с путями
; до 252 символов. Старый деинсталлятор при обновлении не удаляет файлы, а
; переносит их в $PLUGINSDIR\old-install\… (см. un.atomicRMDir в
; uninstaller.nsh); там путь переваливает за MAX_PATH (260) и Rename падает —
; деинсталлятор завершается с кодом 2, установщик повторяет попытку 5 раз и
; показывает «Не удалось закрыть Kurilka», хотя приложение закрыто.
;
; Поэтому до вызова старого деинсталлятора вычищаем этот каталог: robocopy
; /MIR с пустого каталога умеет длинные пути, RMDir /r добивает остатки.
; Каталог всё равно не нужен: в 1.0.7+ он не собирается.
; ---------------------------------------------------------------------------
!macro KURILKA_PURGE_LEGACY_UNPACKED
  Push $0
  Push $1

  ${If} $INSTDIR != ""
  ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar.unpacked\*.*"
    !insertmacro KURILKA_LOG "перед обновлением чищу legacy-каталог $INSTDIR\resources\app.asar.unpacked (артефакты Capacitor/Gradle с путями >260 символов ломали старый деинсталлятор)"

    ; $TEMP, а не $PLUGINSDIR: в деинсталляторе InitPluginsDir может быть не вызван
    CreateDirectory "$TEMP\kurilka-empty"
    nsExec::ExecToStack '"$SYSDIR\robocopy.exe" "$TEMP\kurilka-empty" "$INSTDIR\resources\app.asar.unpacked" /MIR /R:0 /W:0 /NFL /NDL /NJH /NJS /NC /NS'
    Pop $1 ; код robocopy (0-7 — успех, 8+ — ошибка)
    Pop $0
    !insertmacro KURILKA_LOG "robocopy purge: код $1"
    RMDir "$TEMP\kurilka-empty"

    ; остатки пустых каталогов; ошибки не критичны
    RMDir /r "$INSTDIR\resources\app.asar.unpacked"
    ${If} ${FileExists} "$INSTDIR\resources\app.asar.unpacked\*.*"
      !insertmacro KURILKA_LOG "внимание: каталог app.asar.unpacked удалён не полностью"
    ${Else}
      !insertmacro KURILKA_LOG "legacy-каталог app.asar.unpacked удалён"
    ${EndIf}
  ${EndIf}

  Pop $1
  Pop $0
!macroend

; ---------------------------------------------------------------------------
; .onInit (вызывается после ALLOW_ONLY_ONE_INSTALLER_INSTANCE и initMultiUser)
; ---------------------------------------------------------------------------
!macro customInit
  !insertmacro KURILKA_LOG "=============================================================="
  !insertmacro KURILKA_LOG "Kurilka ${VERSION} — старт установщика/обновления"
  !insertmacro KURILKA_LOG "файл установщика: $EXEPATH"
  !insertmacro KURILKA_LOG "каталог установки: $INSTDIR"
  !insertmacro KURILKA_LOG "TEMP: $TEMP"
  !insertmacro KURILKA_LOG "LOCALAPPDATA: $LOCALAPPDATA"
  !insertmacro KURILKA_LOG "APPDATA: $APPDATA"

  ${GetParameters} $0
  !insertmacro KURILKA_LOG "параметры запуска: [$0]"
  ${If} ${isUpdated}
    !insertmacro KURILKA_LOG "режим: обновление существующей установки (--updated)"
  ${Else}
    !insertmacro KURILKA_LOG "режим: обычная установка"
  ${EndIf}
  ${If} ${Silent}
    !insertmacro KURILKA_LOG "режим UI: silent (/S)"
  ${Else}
    !insertmacro KURILKA_LOG "режим UI: обычный (с окном установщика)"
  ${EndIf}
!macroend

; ---------------------------------------------------------------------------
; Проверка запущенного приложения вместо стандартной (FindWindow по заголовку).
; Вызывается из installSection.nsh (CHECK_APP_RUNNING) и из un.checkAppRunning.
; ---------------------------------------------------------------------------
!macro customCheckAppRunning
  !insertmacro KURILKA_LOG "--- customCheckAppRunning: строгая проверка процесса ${KURILKA_APP_EXE} (заголовки окон игнорируются) ---"

  Push $R0
  Push $R1

  !insertmacro KURILKA_APP_RUNNING $R0
  ${If} $R0 == "0"
    !insertmacro KURILKA_LOG "процесс ${KURILKA_APP_EXE} не найден — установка продолжается"
    DetailPrint "${KURILKA_APP_EXE} не запущен"
  ${Else}
    !insertmacro KURILKA_LOG "процесс ${KURILKA_APP_EXE} найден — завершаю (2 попытки, затем вопрос пользователю)"
    DetailPrint "$(appClosing)"

    StrCpy $R1 "0" ; номер попытки
    ${Do}
      IntOp $R1 $R1 + 1
      ${If} $R1 == 1
        ; первая попытка без /T: при автообновлении установщик вложен в приложение
        !insertmacro KURILKA_KILL_APP 0
      ${Else}
        !insertmacro KURILKA_KILL_APP 1
      ${EndIf}

      Sleep 1200
      !insertmacro KURILKA_APP_RUNNING $R0
      ${If} $R0 == "1"
        !insertmacro KURILKA_LOG "попытка $R1: процесс ${KURILKA_APP_EXE} всё ещё запущен"
        ${If} $R1 > 1
          ; не закрывается (например, запущен от другого пользователя или от админа)
          MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
          Quit
        ${EndIf}
      ${EndIf}
    ${LoopWhile} $R0 == "1"

    !insertmacro KURILKA_LOG "процесс ${KURILKA_APP_EXE} завершён за $R1 попыт. — установка продолжается"
    Sleep 300 ; дать Windows отпустить файлы образа
  ${EndIf}

  ; приложение закрыто — можно чистить legacy-каталог перед старым деинсталлятором
  !insertmacro KURILKA_PURGE_LEGACY_UNPACKED

  Pop $R1
  Pop $R0
!macroend

; ---------------------------------------------------------------------------
; Результат работы деинсталлятора предыдущей версии (installUtil.nsh:
; handleUninstallResult). По умолчанию при любом коде != 0 electron-builder
; показывает модальное окно «Не удалось удалить старые файлы приложения…» и
; делает Quit — а в silent-режиме (/S) это окно вообще никто не закроет и
; установка зависает навсегда.
;
; Поэтому код возврата только логируем и продолжаем установку: новые файлы
; распаковываются поверх старых, а недоделки старого деинсталлятора не мешают.
; ---------------------------------------------------------------------------
!macro customUnInstallCheck
  ${If} $R0 != 0
    !insertmacro KURILKA_LOG "старый деинсталлятор вернул код $R0 — продолжаю установку поверх (файлы предыдущей версии могли остаться)"
  ${Else}
    !insertmacro KURILKA_LOG "старая версия удалена (код 0)"
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  !insertmacro customUnInstallCheck
!macroend

; ---------------------------------------------------------------------------
; Файлы установлены
; ---------------------------------------------------------------------------
!macro customInstall
  !insertmacro KURILKA_LOG "файлы установлены в $INSTDIR — установка завершена успешно"
!macroend

; ---------------------------------------------------------------------------
; Удаление: те же записи в лог; строгую проверку процесса делает
; наш customCheckAppRunning через un.checkAppRunning
; ---------------------------------------------------------------------------
!macro customUnInit
  !insertmacro KURILKA_LOG "=============================================================="
  !insertmacro KURILKA_LOG "Kurilka ${VERSION} — старт удаления"
  !insertmacro KURILKA_LOG "каталог установки: $INSTDIR"
!macroend

!macro customUnInstall
  !insertmacro KURILKA_LOG "удаление Kurilka завершено"
!macroend

!endif ; KURILKA_INSTALLER_NSH
