##Features not available from pisignage.com
 
1. User management
1. Reports module
1. Notice Creation
1. IP Location of players 
1. Option to set name & location for each player
1. Auto deploy when group config screen is exited
1. Calendar view for multiple playlists scheduling under Group
1. Link edit
1. Availability of beta version
1. System Notice as part of playlist

**1.6.0**    
1. customized logo and url (directly change at public/app/img/pisignage-logo.png and public/app/partials/menu.jade)    
2. UI changes (specific to pisignage.com)    
3. editing of links    
4. Showing playlists associated with Asset in Asset List and Edit screens, thumbnail in Edit assets    
5. License Status, player name change, location display    

**1.7.0**    
1. Assign asset directly to multiple playlists in asset details screen and assets list screen    
2. Deploy All button    
3. warn user to deploy in playlist   
4. deploy to groups from playlist    
5. Player MAC address display on the server page    
6. font download from Google for offline use    
7. tooltips    

**1.8.5**
1. drag and drop of assets to upload

**1.9.5a**
1. Randomising assets order in a playlist


**2.0.0**
1. In line with player version 2.0.0

**2.2.1**

1. Inline with pisignage.com release 2.2.1 (**074d2b4**)
1. Deprecate warnings removed for req.param, Buffer and mongoose promises
1. Support for new socket.io and faster disconnection
    - for the new socket.io version to be used specify the http protocol in server name if server does not support https protocol
1. Support for player configuration
    - Specify reboot of player everyday
    - mainzoneOnly flag in videoWindow to support full screen video in custom layouts
    - Online only playlist which is scheduled only when player is online
    - Audio playlist on HDMI port configuration
1. OpenVG (beta) ticker support
1. Show player uptime, processor temperature and space available in player (in player screen)
1. Alphabetical listing of players and all assets, groups, labels and playlists
1. Single button to deploy to all groups
1. Last sync, last reported format change to time ago
1. Auto orientation of image based on image header
1. Snapshot orientation corrected for portrait modes
1. Remove spaces from zipfile names

**2.3.0**

1. Inline with pisignage.com release 2.3.0 (**46f2de9**)
1. Kiosk UI (either in-built or provide url/zip of your UI app) - under group settings
1. Gapless video play (BETA)  - under group settings
1. Player-server communication interval under settings
1. Programmable delay for sending keystrokes to webpage link screen instead of fixed 10 seconds - under weblink 


**2.5.4**

1. Inline with pisignage.com release 2.5.4 (**a8a234f96**)  
    - Media RSS, video/image text messages, asset specific ticker message, zone4 video support, mute support for video streaming   
    - Support for Pi 4 and 4K assets
    - Support for start and end hour for asset validity period 
    - Local folder/file play support 
    - Support shuffle content before play and merge alternate assets from different playlists options for group playlists
2. Added dashboard
3. Remove deprecate warnings and server crashes 
4. Default resolution of new groups changed to auto 
5. Display CPU temperature both in Centigrade and Fahrenheit
6. Auto adjustment of end-date when start-date is changed to the start date (if end date is earlier)
7. Limits enhanced - file size for upload to 5GB, max files to 100, max playlists to schedule to 100  
8. Issue fixes with UI 
9. Lexicographic sorting of assets and playlists

**3.2.0a**

1. syncing with 3.2.0a player software features
2. Additional Groups and Player specific playlists are not available
3. Week number schedule is not available

**v2-beta**

1. Fixed: media upload in the new UI (`/v2/`) failed with `timeout of 15000ms exceeded` for any upload taking longer than 15 seconds (large videos, slow links). Uploads now have no time limit
2. Cancel button for an upload in progress
3. Partial files left in the media folder by a cancelled or interrupted upload are now removed
4. Snapshot, shell command and playlist change requests wait for the player's reply instead of timing out after 15 seconds
5. Export (Settings): download media, playlists, groups, players, labels and licenses as one zip file. Passwords are not included. Limited to 2 GB of content (`EXPORT_MAX_MB` to change)
6. Move to piSignage Cloud (Settings): copy media, links, playlists, groups and labels into a piSignage cloud or self-hosted account, then move players to it. Each player is checked for reaching the new server before it is moved
7. Run `npm install` after updating: this release adds the `archiver` and `form-data` packages
