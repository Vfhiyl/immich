---
sidebar_position: 1
---

# Mobile Backup

## Overview

Immich supports uploading photos and videos from your mobile device to the server automatically.

When backup is enabled, Immich will upload new photos and videos from selected albums when you open or resume the app, as well as in the background while the phone is locked and charging, so that backing up does not get in your way or drain the battery. It also waits in power saving (Low Power) mode and while the phone is hot. Uploads that are interrupted continue where they stopped.

A backup you start on the backup page keeps going when you leave the app on Android 14 and later (with a notification) and on iOS 26 and later (with its progress shown by the system, where you can also stop it). Otherwise it stops when you leave the app and continues the next time you open it.

<img
src={require('./img/enable-backup-button.webp').default}
width="400px"
title="Upload button"
/>

## General Features

### Backup albums selection

<img
src={require('./img/backup-album-selection.webp').default}
width="400px"
title="Backup album selection"
/>

You can select which albums on your mobile device to back up to the server. You can also exclude specific albums (by double-tapping on them) from being backed up. This is useful for iOS users since assets can belong to multiple albums. For example, you may want to back up all assets except those in the "Videos" album.

### Deduplication

When you first select albums for backup, Immich calculates a checksum for each file's content. This checksum identifies assets already on the server—whether uploaded via CLI, web interface, or another device. Files matching existing assets are skipped, preventing duplicate uploads and saving bandwidth.

### Networking requirements

By default, Immich will only upload photos and videos when connected to Wi-Fi. You can change this behavior in the backup settings page.

The network is checked again during a backup: when Wi-Fi is lost, what is left of the files that need Wi-Fi waits for it.

<img
src={require('./img/backup-options.webp').default}
width="400px"
title="Upload button"
/>

### Backup album synchronization

<img
src={require('./img/backup-album-sync.webp').default}
width="400px"
title="Backup album synchronization option"
/>

When enabled, Immich automatically creates albums on the server that mirror the albums on your mobile device. Photos and videos are organized into these server-side albums to match your device's album structure, making it easy to find and browse your content the same way you do on your phone.

This is a one-way sync from your device to the server. You can enable this feature at any time and use the **Reorganize into album** button to backfill existing uploads into their corresponding albums.

## Platform Specific Features

### Android

<img
src={require('./img/android-backup-options.webp').default}
width="400px"
title="Android backup options"
/>

- It is a well-known problem that some Android models are very strict with battery optimization settings, which can cause a problem with the background worker. Please visit [Don't kill my app](https://dontkillmyapp.com/) for a guide on disabling this setting on your phone.
- You can set the minimum delay from the time a photo is taken to when the background upload task will run.
- While a backup runs, whether in the app or in the background, a notification shows how many files are backed up of how many, how many are left, and how many wait for Wi-Fi or failed, updated at most once a second. It cannot be dismissed while the backup runs (Android 14 and later let you dismiss it anyway; it shows again with the next update). When the backup ends, it tells whether it completed, failed for some files, paused with files left (for example when the phone is used during a background backup), or waits for Wi-Fi; that notification can be dismissed.

### iOS

- You must enable **Background App Refresh** for the app to work in the background. You can enable it in the Settings app under General > Background App Refresh.

<div style={{textAlign: 'center'}}>
<img src={require('./img/background-app-refresh.webp').default} width="30%" title="background-app-refresh" />
</div>

- iOS automatically manages background tasks; the app cannot control when the background upload task will run. The more frequently you open the app, the more often background tasks will run.
- iOS backs up in the background while the phone is not in use and connected to power. Uploads that iOS has already been handed go on at its discretion. Files larger than what the server takes in one request (see `IMMICH_UPLOAD_MAX_APPEND_SIZE` on the storage backends page) are uploaded while the app is open.

#### iCloud Backup

Local albums containing assets from iCloud and marked for backup in Immich will be pulled from iCloud and temporarily stored in the app's cache folder. Once the hashing and uploading process is completed, the temporary files will be emptied.

This process may consume additional data and storage space on your device, especially if you have a large number of iCloud photos and videos. Please ensure you have sufficient storage space and monitor your data usage if you are not connected to Wi-Fi.
