/**
 * android-icons.js — фирменная иконка «Курилки» для Android-проекта.
 *
 * Capacitor при `npx cap add android` создаёт стандартные иконки:
 * зелёного робота Android в mipmap-&lt;плотность&gt;/ic_launcher.png и адаптивные
 * mipmap-anydpi-v26/ic_launcher(.round).xml. Из-за адаптивных XML
 * Android на новых версиях показывает именно их, а не наши PNG,
 * поэтому эти XML удаляем, а во все плотности кладём icon-512.png.
 *
 * Запуск: npm run android:icons
 * (запускать после `npx cap add android` / `npx cap sync android`)
 */

const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const SOURCE = path.join(ROOT, 'icon-512.png');
const RES = path.join(ROOT, 'android', 'app', 'src', 'main', 'res');

// Плотности экрана и соответствующие папки mipmap
const DENSITIES = ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi'];
const ICON_NAMES = ['ic_launcher.png', 'ic_launcher_round.png'];

function main() {
    if (!fs.existsSync(RES)) {
        console.error('android-icons: нет android/app/src/main/res — сначала выполните `npx cap add android`');
        process.exit(1);
    }
    if (!fs.existsSync(SOURCE)) {
        console.error('android-icons: не найден icon-512.png в корне проекта');
        process.exit(1);
    }

    // 1. Убираем адаптивные иконки, иначе Android покажет их вместо нашей
    const anydpi = path.join(RES, 'mipmap-anydpi-v26');
    if (fs.existsSync(anydpi)) {
        for (const file of fs.readdirSync(anydpi)) {
            if (file.endsWith('.xml')) {
                fs.rmSync(path.join(anydpi, file), { force: true });
                console.log(`  - mipmap-anydpi-v26/${file}`);
            }
        }
        if (fs.readdirSync(anydpi).length === 0) {
            fs.rmdirSync(anydpi);
            console.log('  - mipmap-anydpi-v26/ (папка пуста, удалена)');
        }
    }

    // 2. Кладём нашу иконку во все плотности
    for (const density of DENSITIES) {
        const dir = path.join(RES, `mipmap-${density}`);
        fs.mkdirSync(dir, { recursive: true });
        for (const name of ICON_NAMES) {
            fs.copyFileSync(SOURCE, path.join(dir, name));
            console.log(`  + mipmap-${density}/${name}`);
        }
    }

    console.log('android-icons: готово');
}

main();
