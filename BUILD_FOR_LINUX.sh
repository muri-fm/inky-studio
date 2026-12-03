cd "`dirname "$0"`"

# Uses: https://github.com/electron-userland/electron-packager
# To install it globally:
#
#     npm install electron-packager -g
#

# Clean
rm -rf inky-studio-linux-x64/ "Inky Studio-linux-x64/"
rm -rf ReleaseUpload

# Ensure it's correctly/fully installed first
( cd app && npm install )

# Linux
electron-packager app "Inky Studio" --platform=linux --arch=x64 --icon=resources/Icon.icns --extend-info=resources/info.plist --prune --asar.unpackDir="main-process/ink" --ignore="inklecate_mac"
mv "Inky Studio-linux-x64" inky-studio-linux-x64

# Create a zip files ready for upload on Windows/Linux
mkdir -p ReleaseUpload
zip -r ReleaseUpload/inky-studio-linux.zip inky-studio-linux-x64

#Prepare AppImage build structure
mkdir -p AppImage/opt/inky-studio
mkdir -p AppImage/usr/share/pixmaps

cp resources/AppRun AppImage/
cp resources/com.inkle.inky.desktop AppImage/com.muri.inky-studio.desktop
cp resources/Icon1024.png AppImage/inky-studio.png
cp resources/Icon1024.png AppImage/usr/share/pixmaps/inky-studio.png
cp -r inky-studio-linux-x64/* AppImage/opt/inky-studio/

#Build AppImage File ready for upload
ARCH=x86_64 ./build/appimagetool-x86_64.AppImage -n AppImage ReleaseUpload/inky-studio.AppImage
