# Probar en iPhone sin Expo Go

La extracción RAR usa código nativo. Instala un development build de esta app en el iPhone y usa Expo CLI solo para servir el JavaScript; Expo Go no contiene el módulo RAR.

## Preparación inicial

1. Inicia sesión y enlaza este proyecto con tu cuenta de Expo:

   ```sh
   npx eas-cli@latest login
   npx eas-cli@latest init
   ```

2. Registra el iPhone para una instalación interna:

   ```sh
   npx eas-cli@latest device:create
   ```

   Abre en el iPhone el enlace de registro y completa los pasos que muestra.

3. Genera el development build en la nube:

   ```sh
   npx eas-cli@latest build --platform ios --profile development
   ```

4. Instala la app desde el enlace/QR de la página del build. En el ordenador inicia Metro:

   ```sh
   npx expo start --dev-client
   ```

   Abre **Descompresor** en el iPhone y conéctalo al servidor. No abras Expo Go.

## Probar sin servidor de desarrollo

El perfil `preview` incorpora el JavaScript en la app; el iPhone no necesita conectarse a Metro:

```sh
npx eas-cli@latest build --platform ios --profile preview
```

Instala el artefacto desde la página del build. Vuelve a generar el build preview cuando quieras incluir cambios nuevos.

Las instalaciones internas de iOS requieren una cuenta activa del Apple Developer Program y que el iPhone esté registrado en el perfil de aprovisionamiento. EAS compila en la nube, por lo que no hace falta Xcode ni un simulador de PC.

## IPA sin firma para pruebas personales

En GitHub Actions, ejecuta manualmente **Build iOS IPA** en la rama que quieras probar. Cuando termine,
descarga **Descompresor-iOS** y descomprime el artefacto para obtener `Descompresor.ipa`.

Este IPA contiene el JavaScript de la versión Release. Antes de instalarlo en un iPhone con iOS estándar,
fírmalo con tu método de pruebas y usa un perfil que incluya el dispositivo. Para obtener un instalador
firmado desde EAS, usa el perfil `preview` indicado arriba.
